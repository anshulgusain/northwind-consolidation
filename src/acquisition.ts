import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import type { IssuesLog } from './issues.js';
import { readCsv, parseMoney, source } from './parsers/csv.js';
import { getRate, DEFAULT_PL_RATE_TYPES } from './fx.js';

// ---------- figures ----------

export interface Figure {
  value: Decimal | null;
  /** Currency, or a unit such as 'INR per GBP' / 'ratio'. */
  currency: string;
  sources: string[];
  nullReason?: string;
}

const uniq = (xs: string[]) => [...new Set(xs)];

function fig(value: Decimal | null, currency: string, sources: string[], nullReason?: string): Figure {
  return { value, currency, sources: uniq(sources), ...(value === null ? { nullReason: nullReason ?? 'input missing' } : {}) };
}

/** Computes from dependency figures; null (with reason) if any dependency is null. */
function derive(name: string, currency: string, deps: Record<string, Figure>, fn: (v: Record<string, Decimal>) => Decimal, extra: string[] = []): Figure {
  const sources = [...Object.values(deps).flatMap((d) => d.sources), ...extra];
  const missing = Object.entries(deps).filter(([, d]) => d.value === null).map(([k]) => k);
  if (missing.length) return fig(null, currency, sources, `${name} needs ${missing.join(', ')}, which is missing`);
  return fig(fn(Object.fromEntries(Object.entries(deps).map(([k, d]) => [k, d.value!]))), currency, sources);
}

// ---------- acquisition note (untrusted text: data is extracted, nothing is followed) ----------

export interface AcquisitionNote {
  consideration: { amount: Decimal; currency: string; source: string } | null;
  netAssets: { total: Decimal; totalSource: string; components: { label: string; amount: Decimal; source: string }[] } | null;
  completionDate: { date: string; source: string } | null;
}

const AMOUNT_RE = /^\d{1,3}(,\d{3})*(\.\d+)?$/;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** Strict: "690,000,000" or "690000000" (optional decimals). Trailing sentence punctuation is dropped first. */
const amount = (raw: string): Decimal | null => {
  const s = raw.replace(/\*/g, '').trim().replace(/[.,]+$/, '');
  return AMOUNT_RE.test(s) || /^\d+(\.\d+)?$/.test(s) ? new Decimal(s.replace(/,/g, '')) : null;
};

function parseDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  const day = Number(m[1]);
  if (month < 0 || day < 1 || day > 31) return null;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseAcquisitionNote(path: string, issues: IssuesLog): AcquisitionNote {
  const file = basename(path);
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const src = (i: number) => `${file}:${i + 1}`;
  const note: AcquisitionNote = { consideration: null, netAssets: null, completionDate: null };
  const missing = (what: string, sources: string[]) =>
    issues.blocked({ code: 'ACQ_INPUT_MISSING', message: `Acquisition note: ${what}`, sources: sources.length ? sources : [file] });

  lines.forEach((line, i) => {
    const c = line.match(/\*\*Consideration:\*\*\s*([A-Z]{3})\s*([\d][\d.,]*)/);
    if (c && !note.consideration) {
      const a = amount(c[2]!);
      if (a) note.consideration = { amount: a, currency: c[1]!, source: src(i) };
      else missing(`consideration amount ${JSON.stringify(c[2])} is not a valid number`, [src(i)]);
    }
    const d = line.match(/\*\*Completion date:\*\*\s*(.+?)\s*$/);
    if (d && !note.completionDate) {
      const date = parseDate(d[1]!);
      if (date) note.completionDate = { date, source: src(i) };
      else missing(`completion date ${JSON.stringify(d[1])} not recognised`, [src(i)]);
    }
  });
  if (!note.consideration && !lines.some((l) => /\*\*Consideration:\*\*/.test(l))) missing('consideration not found', []);
  if (!note.completionDate && !lines.some((l) => /\*\*Completion date:\*\*/.test(l))) missing('completion date not found', []);

  // Net-asset table: rows after a | --- | separator.
  const components: { label: string; amount: Decimal; source: string }[] = [];
  let total: { amount: Decimal; source: string } | null = null;
  let inTable = false;
  lines.forEach((line, i) => {
    const row = line.match(/^\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*$/);
    if (!row) { inTable = false; return; }
    if (/^-+$/.test(row[2]!.trim())) { inTable = true; return; }
    if (!inTable) return;
    const label = row[1]!.replace(/\*/g, '').trim();
    const a = amount(row[2]!);
    if (!a) { missing(`net-asset row "${label}" has no valid amount`, [src(i)]); return; }
    if (/^net assets at completion$/i.test(label)) total = { amount: a, source: src(i) };
    else components.push({ label, amount: a, source: src(i) });
  });
  const t = total as { amount: Decimal; source: string } | null;
  if (!t) {
    missing('net assets at completion (table total) not found', []);
  } else {
    note.netAssets = { total: t.amount, totalSource: t.source, components };
    const sum = components.reduce((s, x) => s.plus(x.amount), new Decimal(0));
    if (components.length && !sum.equals(t.amount)) {
      issues.blocked({
        code: 'ACQ_NA_MISMATCH',
        message: `Net-asset components sum to ${sum.toString()} but the total says ${t.amount.toString()}`,
        sources: [...components.map((x) => x.source), t.source],
        details: { componentsSum: sum, total: t.amount },
      });
    }
  }
  return note;
}

// ---------- entities.csv ----------

export interface EntityInfo {
  ownership: Decimal | null;
  acquisitionDate: string | null;
  currency: string;
  source: string;
}

export function loadEntity(path: string, id: string): EntityInfo | null {
  for (const { row, line } of readCsv(path)) {
    if (row.entity_id !== id) continue;
    const pct = parseMoney(row.ownership_pct);
    return {
      ownership: pct === null ? null : pct.div(100),
      acquisitionDate: /^\d{4}-\d{2}-\d{2}$/.test(row.acquisition_date ?? '') ? row.acquisition_date! : null,
      currency: row.functional_currency ?? '',
      source: source(path, line),
    };
  }
  return null;
}

// ---------- computeAcquisition ----------

export interface AcquisitionOptions {
  entity: string;
  notePath: string;
  entitiesPath: string;
  fxPath?: string;
  /** YYYY-MM-DD; closing rate date. */
  periodEnd: string;
  /** The subsidiary's lines (group codes, local currency), after posted journals. */
  lines: Line[];
  /** Parent's investment line, for a cross-check against consideration at spot. */
  parentInvestment?: Line;
  plRateTypes?: Record<string, string>;
  issues: IssuesLog;
}

/**
 * Goodwill, NCI and the subsidiary's translation difference (policy 4, proportionate NCI).
 * All inputs come from the note, entities.csv, fx_rates.csv and the lines. Nothing is rounded.
 */
export function computeAcquisition(opts: AcquisitionOptions): { figures: Record<string, Figure> } {
  const { issues, entity } = opts;
  const note = parseAcquisitionNote(opts.notePath, issues);
  const ent = loadEntity(opts.entitiesPath, entity);
  const entSrc = ent ? [ent.source] : [basename(opts.entitiesPath)];
  const cur = ent?.currency ?? note.consideration?.currency ?? '';
  const f: Record<string, Figure> = {};

  if (!ent) issues.blocked({ code: 'ACQ_INPUT_MISSING', message: `${entity} not found in entities.csv`, entity, sources: entSrc });
  else {
    if (ent.ownership === null) issues.blocked({ code: 'ACQ_INPUT_MISSING', message: `${entity} ownership_pct missing or invalid`, entity, sources: entSrc });
    if (ent.acquisitionDate === null) issues.blocked({ code: 'ACQ_INPUT_MISSING', message: `${entity} acquisition_date missing or invalid`, entity, sources: entSrc });
  }
  if (ent?.acquisitionDate && note.completionDate && ent.acquisitionDate !== note.completionDate.date) {
    issues.blocked({
      code: 'ACQ_DATE_MISMATCH',
      message: `Completion date in the note (${note.completionDate.date}) differs from entities.csv (${ent.acquisitionDate})`,
      entity,
      sources: [note.completionDate.source, ...entSrc],
    });
  }
  let consideration = note.consideration;
  if (consideration && ent && consideration.currency !== ent.currency) {
    issues.blocked({
      code: 'ACQ_INPUT_MISSING',
      message: `Consideration is in ${consideration.currency} but ${entity}'s functional currency is ${ent.currency}; not used`,
      entity,
      sources: [consideration.source, ...entSrc],
    });
    consideration = null;
  }

  // Inputs as figures.
  f.ownership = fig(ent?.ownership ?? null, 'ratio', entSrc, 'ownership_pct missing');
  f.consideration_inr = consideration ? fig(consideration.amount, cur, [consideration.source]) : fig(null, cur, [basename(opts.notePath)], 'consideration not found in the note');
  f.net_assets_acquisition_inr = note.netAssets ? fig(note.netAssets.total, cur, [note.netAssets.totalSource]) : fig(null, cur, [basename(opts.notePath)], 'net assets at completion not found');

  // 1. INR
  f.nci_acquisition_inr = derive('NCI at acquisition', cur, { ownership: f.ownership, na: f.net_assets_acquisition_inr }, (v) => new Decimal(1).minus(v.ownership!).times(v.na!));
  f.goodwill_inr = derive('Goodwill', cur, { consideration: f.consideration_inr, nci: f.nci_acquisition_inr, na: f.net_assets_acquisition_inr }, (v) => v.consideration!.plus(v.nci!).minus(v.na!));

  // 2. Rates (INR per GBP)
  const rateFig = (type: string, asOf?: string): Figure => {
    if (type === '') return fig(null, `${cur} per GBP`, [basename(opts.fxPath ?? 'fx_rates.csv')], 'rate type not configured');
    if (asOf === undefined && (type === 'spot' || type === 'closing')) return fig(null, `${cur} per GBP`, entSrc, `${type} date unknown`);
    const r = getRate('GBP', cur, type, { issues, entity, ...(opts.fxPath ? { path: opts.fxPath } : {}), ...(asOf ? { asOf } : {}) });
    return r ? fig(r.rate, `${cur} per GBP`, r.sources) : fig(null, `${cur} per GBP`, [basename(opts.fxPath ?? 'fx_rates.csv')], `no ${type} GBP/${cur} rate`);
  };
  const plType = (opts.plRateTypes ?? DEFAULT_PL_RATE_TYPES)[entity] ?? '';
  if (!plType) issues.blocked({ code: 'ACQ_INPUT_MISSING', message: `No P&L rate type configured for ${entity}`, entity, sources: entSrc });
  f.rate_spot = rateFig('spot', ent?.acquisitionDate ?? undefined);
  f.rate_closing = rateFig('closing', opts.periodEnd);
  f.rate_pl_average = rateFig(plType);

  // 3. GBP goodwill / NCI at acquisition
  f.goodwill_gbp_spot = derive('Goodwill at spot', 'GBP', { gw: f.goodwill_inr, r: f.rate_spot }, (v) => v.gw!.div(v.r!));
  f.goodwill_gbp_closing = derive('Goodwill at closing', 'GBP', { gw: f.goodwill_inr, r: f.rate_closing }, (v) => v.gw!.div(v.r!));
  f.goodwill_translation_diff_gbp = derive('Goodwill retranslation', 'GBP', { c: f.goodwill_gbp_closing, s: f.goodwill_gbp_spot }, (v) => v.c!.minus(v.s!));
  f.nci_acquisition_gbp = derive('NCI at acquisition (GBP)', 'GBP', { nci: f.nci_acquisition_inr, r: f.rate_spot }, (v) => v.nci!.div(v.r!));

  // 4. From the lines (local currency)
  const sumLines = (name: string, pick: (l: Line) => boolean, sign: 1 | -1): Figure => {
    const ls = opts.lines.filter((l) => l.entity === entity && pick(l));
    const sources = ls.flatMap((l) => l.sources);
    if (ls.some((l) => l.amount === null)) return fig(null, cur, sources, `${name}: a line has no amount`);
    const total = ls.reduce((t, l) => t.plus(l.amount!), new Decimal(0));
    return fig(sign === 1 ? total : total.neg(), cur, sources.length ? sources : entSrc);
  };
  f.h2_profit_inr = sumLines('Post-acquisition profit', (l) => /^[4-8]/.test(l.code), -1);
  f.closing_net_assets_inr = sumLines('Closing net assets', (l) => /^[12]/.test(l.code), 1);
  const equityInLines = sumLines('Equity', (l) => /^3/.test(l.code), -1);

  const roll = derive('NA roll-forward', cur, { c: f.closing_net_assets_inr, a: f.net_assets_acquisition_inr, p: f.h2_profit_inr }, (v) => v.c!.minus(v.a!).minus(v.p!));
  if (roll.value && !roll.value.isZero()) {
    issues.blocked({
      code: 'ACQ_NA_ROLLFORWARD',
      message: `Closing net assets ≠ acquisition net assets + post-acquisition profit (difference ${roll.value.toString()} ${cur})`,
      entity,
      sources: roll.sources,
      details: { difference: roll.value },
    });
  }
  if (equityInLines.value && f.net_assets_acquisition_inr.value && !equityInLines.value.equals(f.net_assets_acquisition_inr.value)) {
    issues.flagged({
      code: 'ACQ_NA_MISMATCH',
      message: `Equity in ${entity}'s lines (${equityInLines.value.toString()}) differs from net assets at completion in the note (${f.net_assets_acquisition_inr.value.toString()})`,
      entity,
      sources: [...equityInLines.sources, ...f.net_assets_acquisition_inr.sources],
    });
  }

  // 5. Translation difference on net assets
  f.na_translation_diff_gbp = derive('NA translation difference', 'GBP',
    { cna: f.closing_net_assets_inr, rc: f.rate_closing, ana: f.net_assets_acquisition_inr, rs: f.rate_spot, p: f.h2_profit_inr, ra: f.rate_pl_average },
    (v) => v.cna!.div(v.rc!).minus(v.ana!.div(v.rs!).plus(v.p!.div(v.ra!))));
  f.nci_translation_diff_gbp = derive('NCI share of translation difference', 'GBP', { d: f.na_translation_diff_gbp, o: f.ownership }, (v) => new Decimal(1).minus(v.o!).times(v.d!));
  f.owners_translation_diff_gbp = derive('Owners share of translation difference', 'GBP', { d: f.na_translation_diff_gbp, o: f.ownership }, (v) => v.o!.times(v.d!));
  f.owners_translation_reserve_gbp = derive('Owners translation reserve movement', 'GBP', { na: f.owners_translation_diff_gbp, gw: f.goodwill_translation_diff_gbp }, (v) => v.na!.plus(v.gw!));

  // 6. NCI
  f.nci_profit_share_gbp = derive('NCI share of profit', 'GBP', { p: f.h2_profit_inr, r: f.rate_pl_average, o: f.ownership }, (v) => new Decimal(1).minus(v.o!).times(v.p!.div(v.r!)));
  f.nci_closing_gbp = derive('NCI closing', 'GBP', { a: f.nci_acquisition_gbp, p: f.nci_profit_share_gbp, t: f.nci_translation_diff_gbp }, (v) => v.a!.plus(v.p!).plus(v.t!));

  // 7. Cross-check the parent's investment against consideration at spot
  const inv = opts.parentInvestment;
  if (inv && inv.amount !== null && consideration && ent?.acquisitionDate) {
    const r = getRate(inv.currency, consideration.currency, 'spot', { issues, entity, asOf: ent.acquisitionDate, ...(opts.fxPath ? { path: opts.fxPath } : {}) });
    if (r) {
      const expected = consideration.amount.div(r.rate);
      if (expected.toFixed(2) !== inv.amount.toFixed(2)) {
        issues.flagged({
          code: 'ACQ_INVESTMENT_MISMATCH',
          message: `Parent investment ${inv.currency} ${inv.amount.toFixed(2)} ≠ consideration at spot ${inv.currency} ${expected.toFixed(2)}`,
          entity,
          sources: uniq([...inv.sources, consideration.source, ...r.sources]),
          details: { investment: inv.amount, expected },
        });
      }
    }
  }

  return { figures: f };
}
