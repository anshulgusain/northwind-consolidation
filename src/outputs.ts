import { Decimal } from 'decimal.js';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Issue } from './types.js';
import type { PipelineResult, ControlFigure } from './pipeline.js';
import { eliminationsCsv } from './eliminations.js';

// ---------- helpers (deterministic) ----------

/** Policy 7: round only when writing. */
const num = (d: Decimal): number => Number(d.toFixed(2));
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** JSON with recursively sorted keys, 2-space indent, trailing newline. Decimals must already be converted. */
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2) + '\n';
}

/** Full-precision Decimals → strings (for issue details). */
const plain = (v: unknown): unknown => {
  if (Decimal.isDecimal(v)) return (v as Decimal).toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
};

const DATA_DIR = () => resolve(process.cwd(), 'data');
export function assertNotInData(path: string): void {
  const target = resolve(path);
  const rel = relative(DATA_DIR(), target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`Refusing to write into data/: ${target}`);
}

// ---------- control_figures_ag.json ----------

const cfValue = (f: ControlFigure | undefined) =>
  !f ? { value: null, reason: 'not computed' } : f.value === null ? { value: null, reason: f.reason ?? 'missing' } : num(f.value);

export function controlFiguresJson(r: PipelineResult): Record<string, unknown> {
  const cf = r.controlFigures;
  return {
    goodwill_closing: cfValue(cf.goodwill_closing),
    group_profit: cfValue(cf.group_profit),
    group_revenue: cfValue(cf.group_revenue),
    intercompany_difference: {
      total: cfValue(cf['intercompany_difference.total']),
      in_transit: cfValue(cf['intercompany_difference.in_transit']),
      fx_retranslation: cfValue(cf['intercompany_difference.fx_retranslation']),
    },
    journals: {
      posted: r.journals.summary.posted.length,
      rejected: r.journals.summary.rejected.length,
      held: r.journals.summary.held.length,
      ids: { posted: [...r.journals.summary.posted], rejected: [...r.journals.summary.rejected], held: [...r.journals.summary.held] },
    },
    nci_closing: cfValue(cf.nci_closing),
    profit_nci: cfValue(cf.profit_nci),
    profit_owners: cfValue(cf.profit_owners),
    sgd_bank_gbp: cfValue(cf.sgd_bank_gbp),
    total_assets: cfValue(cf.total_assets),
    total_equity: cfValue(cf.total_equity),
    translation_reserve_movement: cfValue(cf.translation_reserve_movement),
  };
}

// ---------- statements ----------

const row = (x: { account: string; name: string; amount: Decimal; sources: string[] }) => ({ account: x.account, name: x.name, amount: num(x.amount), sources: x.sources });
const r2 = (d: Decimal) => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const ZERO = new Decimal(0);
const sumAmt = (rows: { amount: Decimal }[]) => rows.reduce((t, x) => t.plus(x.amount), ZERO);

export interface PresentedRow { account: string; name: string; amount: Decimal; sources: string[] }

/**
 * Balance sheet at 2 dp (policy 7) that balances as published:
 * total assets and total liabilities are rounded once; net assets = their difference;
 * total equity = net assets. If the rounded equity rows don't add up to that, the difference
 * (the rounded opening equity in prior_year_group.csv) is put on retained earnings and returned
 * as `rounding`, to be shown as a movement in changes in equity.
 */
export function presentBalanceSheet(bs: { section: string; account: string; name: string; amount: Decimal; sources: string[] }[]) {
  const sec = (s: string) => bs.filter((x) => x.section === s).sort((a, b) => a.account.localeCompare(b.account));
  const pres = (x: (typeof bs)[number]): PresentedRow => ({ account: x.account, name: x.name, amount: r2(x.amount), sources: x.sources });
  const total_assets = r2(sumAmt(sec('Assets')));
  const total_liabilities = r2(sumAmt(sec('Liabilities')));
  const net_assets = total_assets.minus(total_liabilities);
  const equity = sec('Equity').map(pres);
  const rounding = net_assets.minus(sumAmt(equity));
  if (!rounding.isZero()) {
    const re = equity.find((x) => x.account === '3200') ?? equity[0];
    if (re) re.amount = re.amount.plus(rounding);
  }
  return {
    assets: sec('Assets').map(pres),
    liabilities: sec('Liabilities').map(pres),
    equity,
    totals: { total_assets, total_liabilities, net_assets, total_equity: net_assets },
    rounding,
  };
}

type CieIn = { line: string; share_capital: Decimal; retained_earnings: Decimal; translation_reserve: Decimal; owners_total: Decimal; nci: Decimal; total: Decimal; sources: string[] };

/** Changes in equity at 2 dp; a non-zero presentation rounding is shown as its own movement before the closing row. */
export function presentChangesInEquity(rows: CieIn[], rounding: Decimal, roundingSources: string[]): CieIn[] {
  const out = rows.map((x) => ({ ...x }));
  if (rounding.isZero() || out.length === 0) return out;
  const closing = out.at(-1)!;
  out.splice(out.length - 1, 0, {
    line: 'Rounding difference on opening equity', share_capital: ZERO, retained_earnings: rounding, translation_reserve: ZERO,
    owners_total: rounding, nci: ZERO, total: rounding, sources: roundingSources,
  });
  closing.retained_earnings = closing.retained_earnings.plus(rounding);
  closing.owners_total = closing.owners_total.plus(rounding);
  closing.total = closing.total.plus(rounding);
  return out;
}

const roundingSources = (r: PipelineResult) =>
  r.issues.all().filter((i) => i.code === 'ROUNDING_OPENING_EQUITY').flatMap((i) => i.sources).slice(0, 4);

export function balanceSheetJson(r: PipelineResult): Record<string, unknown> {
  const p = presentBalanceSheet(r.statements!.balanceSheet);
  const out = (x: PresentedRow) => ({ account: x.account, name: x.name, amount: num(x.amount), sources: x.sources });
  return {
    assets: p.assets.map(out),
    liabilities: p.liabilities.map(out),
    equity: p.equity.map(out),
    totals: {
      total_assets: num(p.totals.total_assets),
      total_liabilities: num(p.totals.total_liabilities),
      net_assets: num(p.totals.net_assets),
      total_equity: num(p.totals.total_equity),
    },
  };
}

export function profitAndLossJson(r: PipelineResult): Record<string, unknown> {
  const pl = r.statements!.profitAndLoss;
  const get = (name: string) => num(pl.find((x) => x.name === name)!.amount);
  return {
    lines: pl.filter((x) => x.section !== 'Total').sort((a, b) => a.account.localeCompare(b.account)).map((x) => ({ ...row(x), type: x.section })),
    profit_for_the_year: get('Profit for the year'),
    attributable_to: { owners: get('Attributable to owners of the parent'), nci: get('Attributable to non-controlling interests') },
  };
}

export function changesInEquityJson(r: PipelineResult): Record<string, unknown> {
  const { rounding } = presentBalanceSheet(r.statements!.balanceSheet);
  const rows = presentChangesInEquity(r.statements!.changesInEquity, rounding, roundingSources(r));
  return {
    rows: rows.map((x) => ({
      line: x.line, share_capital: num(x.share_capital), retained_earnings: num(x.retained_earnings), translation_reserve: num(x.translation_reserve),
      owners_total: num(x.owners_total), nci: num(x.nci), total: num(x.total), sources: x.sources,
    })),
  };
}

export function consolidatedTbCsv(r: PipelineResult): string {
  const rows = [...r.consolidatedTb].sort((a, b) => a.account.localeCompare(b.account));
  return ['group_account,account_name,amount_gbp,local_codes,sources',
    ...rows.map((x) => [x.account, q(x.name), x.amount === null ? '' : x.amount.toFixed(2), q(x.localCodes.join('; ')), q(x.sources.join('; '))].join(',')),
  ].join('\n') + '\n';
}

// ---------- issues.json ----------

function primarySource(sources: string[]): { file: string; line: number | null; ref: string | null } {
  const s = sources[0] ?? '';
  const ln = s.match(/^(.+?):(\d+)$/);
  if (ln) return { file: ln[1]!, line: Number(ln[2]), ref: null };
  const rf = s.match(/^(.+?)#(.+)$/);
  if (rf) return { file: rf[1]!, line: null, ref: rf[2]! };
  return { file: s, line: null, ref: null };
}

function amountAffected(i: Issue, r: PipelineResult, rawBySource: Map<string, { amount: Decimal | null; currency: string }>):
  { amount_affected: { amount: number; currency: string } | null; amount_reason?: string } {
  const d = i.details ?? {};
  const jeId = i.sources.map((s) => s.match(/#(JE-[\w-]+)$/)?.[1]).find(Boolean);
  const je = jeId ? r.journalTotals[jeId] : undefined;
  if (i.code.startsWith('JE_') && je) {
    const cur = r.currencies[je.entity] ?? 'GBP';
    const amt = i.code === 'JE_UNBALANCED' && Decimal.isDecimal(d.difference) ? (d.difference as Decimal) : je.debit;
    return { amount_affected: { amount: num(amt), currency: cur } };
  }
  const entityCur = (i.entity && r.currencies[i.entity]) || 'GBP';
  for (const key of ['difference', 'docAmount', 'profit', 'booked'] as const) {
    if (!Decimal.isDecimal(d[key])) continue;
    const cur = key === 'docAmount' && typeof d.docCurrency === 'string' ? d.docCurrency : key === 'difference' ? 'GBP' : entityCur;
    return { amount_affected: { amount: num(d[key] as Decimal), currency: cur } };
  }
  for (const s of i.sources) {
    const hit = rawBySource.get(s);
    if (hit?.amount) return { amount_affected: { amount: num(hit.amount), currency: hit.currency } };
  }
  return { amount_affected: null, amount_reason: 'No single amount applies to this issue' };
}

export function issuesJson(r: PipelineResult): Record<string, unknown> {
  const rawBySource = new Map<string, { amount: Decimal | null; currency: string }>();
  for (const l of r.raw) if (l.sources.length === 1) rawBySource.set(l.sources[0]!, { amount: l.amount, currency: l.currency });
  const issues = [...r.issues.all()].sort((a, b) => a.id.localeCompare(b.id)).map((i) => ({
    id: i.id,
    code: i.code,
    action: i.action,
    problem: i.message,
    entity: i.entity ?? null,
    account: i.account ?? null,
    ...primarySource(i.sources),
    ...amountAffected(i, r, rawBySource),
    sources: i.sources,
    details: plain(i.details ?? {}),
  }));
  return { counts: r.issues.counts(), issues };
}

// ---------- all files ----------

export const OUTPUT_FILES = [
  'balance_sheet.json',
  'changes_in_equity.json',
  'consolidated_tb.csv',
  'control_figures_ag.json',
  'eliminations.csv',
  'issues.json',
  'profit_and_loss.json',
] as const;

/** Every output file as a string, built in memory. Requires statements (checks passed). */
export function buildOutputFiles(r: PipelineResult): Record<(typeof OUTPUT_FILES)[number], string> {
  if (!r.statements) throw new Error(`Cannot build outputs: ${r.statementsError ?? 'statements missing'}`);
  return {
    'balance_sheet.json': stableJson(balanceSheetJson(r)),
    'changes_in_equity.json': stableJson(changesInEquityJson(r)),
    'consolidated_tb.csv': consolidatedTbCsv(r),
    'control_figures_ag.json': stableJson(controlFiguresJson(r)),
    'eliminations.csv': eliminationsCsv(r.eliminations.entries, r.eliminations.removedEquity),
    'issues.json': stableJson(issuesJson(r)),
    'profit_and_loss.json': stableJson(profitAndLossJson(r)),
  };
}
