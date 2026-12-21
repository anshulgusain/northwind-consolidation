import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import { IssuesLog } from './issues.js';
import { readCsv, parseMoney } from './parsers/csv.js';
import { parseTbUs, parseTbUk } from './parsers/index.js';
import { buildIndiaLines } from './india.js';
import { mapLines, aggregate, loadGroupCoa, type AggregatedLine } from './mapping.js';
import { postJournals, type JournalSummary } from './journals.js';
import { applyEntityAdjustments, type Retranslation } from './entityAdjustments.js';
import { translateLines } from './fx.js';
import { computeAcquisition, type Figure } from './acquisition.js';
import { buildEliminations, type EliminationEntry } from './eliminations.js';
import { buildStatements, StatementsError, type Statements } from './statements.js';
import { presentBalanceSheet } from './outputs.js';

export interface PipelineConfig {
  dataDir: string;
  entitiesPath: string;
  coaPath: string;
  overridesPath: string;
  adjustmentsPath: string;
  intercompanyPath: string;
  fxPath: string;
  notePath: string;
  priorYearPath: string;
  inPlMonthlyPath: string;
  maps: Record<string, string>;
  groupCodedEntities: string[];
  /** How each (non-acquired) entity's TB file is laid out. */
  tbFormats: Record<string, 'debit_credit' | 'signed_balance'>;
  acquiredEntity: string;
  periodStart: string;
  periodEnd: string;
  adjustEntities: string[];
  inTransitAccounts: Record<string, { debit: string; credit: string }>;
  fxDifferenceAccount: string;
  investments: Record<string, string>;
  figureNames: Record<string, string>;
  tolerance: string;
}

export const DEFAULT_CONFIG: PipelineConfig = {
  dataDir: 'data',
  entitiesPath: 'data/entities.csv',
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  adjustmentsPath: 'data/adjustments.json',
  intercompanyPath: 'data/intercompany.csv',
  fxPath: 'data/fx_rates.csv',
  notePath: 'data/acquisition_note.md',
  priorYearPath: 'data/prior_year_group.csv',
  inPlMonthlyPath: 'data/in_pl_monthly.csv',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
  tbFormats: { US: 'debit_credit', UK: 'signed_balance' },
  acquiredEntity: 'IN',
  periodStart: '2024-01-01',
  periodEnd: '2024-12-31',
  adjustEntities: ['UK'],
  inTransitAccounts: { UK: { debit: '6300', credit: '2150' } },
  fxDifferenceAccount: '7300',
  investments: { '1600': 'UK', '1610': 'IN' },
  figureNames: { 'UK:1210': 'sgd_bank_gbp', 'UK:2150': 'uk_ic_payable_gbp' },
  tolerance: '0.01',
};

export interface ConsolidatedTbRow {
  account: string;
  name: string;
  amount: Decimal | null;
  localCodes: string[];
  sources: string[];
}

/** A reported control figure, kept with its sources (null only with a reason). */
export interface ControlFigure {
  value: Decimal | null;
  reason?: string;
  sources: string[];
}

export interface PipelineResult {
  config: PipelineConfig;
  issues: IssuesLog;
  currencies: Record<string, string>;
  raw: Line[];
  tb: Line[];
  journals: { lines: Line[]; summary: JournalSummary };
  journalTotals: Record<string, { entity: string; debit: Decimal }>;
  local: Line[];
  adjusted: { lines: Line[]; adjustments: Line[]; retranslations: Retranslation[]; figures: Record<string, Decimal | null> };
  aggregated: AggregatedLine[];
  translated: Line[];
  equity: Line[];
  acquisition: Record<string, Figure>;
  eliminations: { lines: Line[]; entries: EliminationEntry[]; removedEquity: Line[] };
  statements: Statements | null;
  statementsError: string | null;
  consolidatedTb: ConsolidatedTbRow[];
  controlFigures: Record<string, ControlFigure>;
}

const ZERO = new Decimal(0);
const uniq = (xs: string[]) => [...new Set(xs)];
const sumLines = (ls: { amount: Decimal | null }[]) => (ls.some((l) => l.amount === null) ? null : ls.reduce((t, l) => t.plus(l.amount!), ZERO));

/** Runs the whole consolidation in memory. Writes nothing. */
export function runPipeline(config: PipelineConfig = DEFAULT_CONFIG): PipelineResult {
  const issues = new IssuesLog();
  const tolerance = new Decimal(config.tolerance);

  // Entities (currency, TB file, acquisition date) from entities.csv.
  const entities = readCsv(config.entitiesPath).map(({ row }) => ({
    id: row.entity_id ?? '', currency: row.functional_currency ?? '', tbFile: row.tb_file ?? '', acquisitionDate: row.acquisition_date ?? '',
  }));
  const currencies = Object.fromEntries(entities.map((e) => [e.id, e.currency]));

  // 1. Parse.
  const raw: Line[] = [];
  for (const e of entities) {
    const ctx = { entity: e.id, currency: e.currency, issues };
    const tbPath = join(config.dataDir, e.tbFile);
    if (e.id === config.acquiredEntity) {
      raw.push(...buildIndiaLines({ tbPath, plPath: config.inPlMonthlyPath, acquisitionDate: e.acquisitionDate, periodEnd: config.periodEnd, ctx }));
    } else if (config.tbFormats[e.id] === 'debit_credit') raw.push(...parseTbUs(tbPath, ctx));
    else if (config.tbFormats[e.id] === 'signed_balance') raw.push(...parseTbUk(tbPath, ctx));
    else throw new Error(`No TB format configured for entity ${e.id}`);
  }

  // 2. Map → 3. Journals → 4. Entity adjustments → aggregate.
  const mapping = { coaPath: config.coaPath, overridesPath: config.overridesPath, maps: config.maps, groupCodedEntities: config.groupCodedEntities };
  const tb = mapLines(raw, { ...mapping, issues });
  const journals = postJournals({
    path: config.adjustmentsPath, overridesPath: config.overridesPath, mapping, currencies, tbLines: tb,
    periodStart: config.periodStart, periodEnd: config.periodEnd, issues,
  });
  const local = [...tb, ...journals.lines];
  const adjusted = applyEntityAdjustments({
    lines: local, entities: config.adjustEntities, currencies, intercompanyPath: config.intercompanyPath, fxPath: config.fxPath,
    coaPath: config.coaPath, periodEnd: config.periodEnd, inTransitAccounts: config.inTransitAccounts,
    fxDifferenceAccount: config.fxDifferenceAccount, figureNames: config.figureNames, issues,
  });
  const aggregated = aggregate(adjusted.lines);

  // 5. Translate.
  const translated: Line[] = [];
  const equity: Line[] = [];
  for (const e of entities) {
    const r = translateLines(aggregated.filter((l) => l.entity === e.id), e.id, { issues, periodEnd: config.periodEnd, fxPath: config.fxPath });
    translated.push(...r.translated);
    equity.push(...r.equity);
  }

  // 6. Acquisition → 7. Eliminations → 8. Statements.
  const invAccount = Object.entries(config.investments).find(([, sub]) => sub === config.acquiredEntity)?.[0];
  const parentInvestment = invAccount ? aggregated.find((l) => l.code === invAccount && l.entity !== config.acquiredEntity) : undefined;
  const { figures: acquisition } = computeAcquisition({
    entity: config.acquiredEntity, notePath: config.notePath, entitiesPath: config.entitiesPath, fxPath: config.fxPath,
    periodEnd: config.periodEnd, lines: local.filter((l) => l.entity === config.acquiredEntity),
    ...(parentInvestment ? { parentInvestment } : {}), issues,
  });
  const eliminations = buildEliminations({ translated, equity, acquisition, investments: config.investments, acquiredEntity: config.acquiredEntity, issues });

  let statements: Statements | null = null;
  let statementsError: string | null = null;
  try {
    statements = buildStatements({
      lines: eliminations.lines, localLines: aggregated, acquisition, investments: config.investments, acquiredEntity: config.acquiredEntity,
      priorYearPath: config.priorYearPath, coaPath: config.coaPath, entitiesPath: config.entitiesPath, fxPath: config.fxPath,
      periodEnd: config.periodEnd, currencies, tolerance, issues,
    });
  } catch (e) {
    if (!(e instanceof StatementsError)) throw e;
    statementsError = e.message;
  }

  const result: PipelineResult = {
    config, issues, currencies, raw, tb, journals, journalTotals: journalTotals(config.adjustmentsPath), local, adjusted, aggregated,
    translated, equity, acquisition, eliminations, statements, statementsError, consolidatedTb: [], controlFigures: {},
  };
  result.consolidatedTb = buildConsolidatedTb(result);
  explainTbDifference(result, tolerance);
  result.controlFigures = buildControlFigures(result, tolerance);
  return result;
}

/** Total debits per journal id, from the raw file (for "amount affected" in issues.json). */
function journalTotals(path: string): Record<string, { entity: string; debit: Decimal }> {
  const out: Record<string, { entity: string; debit: Decimal }> = {};
  const json = JSON.parse(readFileSync(path, 'utf8')) as { entries?: { id?: unknown; entity?: unknown; lines?: { debit?: unknown }[] }[] };
  for (const e of json.entries ?? []) {
    if (typeof e.id !== 'string' || typeof e.entity !== 'string' || !Array.isArray(e.lines)) continue;
    const debits = e.lines.map((l) => (typeof l.debit === 'string' ? parseMoney(l.debit) : null));
    if (debits.some((d) => d === null)) continue;
    out[e.id] = { entity: e.entity, debit: debits.reduce((t: Decimal, d) => t.plus(d!), ZERO) };
  }
  return out;
}

/** Pre-closing consolidated TB: all group lines by code + equity before profit (from the rollforward). */
function buildConsolidatedTb(r: PipelineResult): ConsolidatedTbRow[] {
  if (!r.statements) return [];
  const coa = loadGroupCoa(r.config.coaPath);
  const rows = new Map<string, { lines: Line[]; localCodes: string[] }>();
  for (const l of r.eliminations.lines) {
    if (l.code.startsWith('3')) continue;
    const row = rows.get(l.code) ?? { lines: [], localCodes: [] };
    row.lines.push(l);
    if (l.entity !== 'ELIM') {
      const codes = (l as AggregatedLine).localCodes ?? (l.localCode ? [l.localCode] : []);
      row.localCodes.push(...codes.map((c) => `${l.entity}:${c}`));
    }
    rows.set(l.code, row);
  }
  const out: ConsolidatedTbRow[] = [...rows].map(([code, { lines, localCodes }]) => ({
    account: code, name: coa.get(code)?.name ?? code, amount: sumLines(lines), localCodes: uniq(localCodes).sort(), sources: uniq(lines.flatMap((l) => l.sources)),
  }));

  const { rollforward } = r.statements;
  const components = { share_capital: '3100', retained_earnings: '3200', translation_reserve: '3300', nci: '3400' } as const;
  for (const [component, code] of Object.entries(components)) {
    const ms = rollforward.filter((m) => m.component === component && m.id !== 'profit');
    const localCodes = r.eliminations.removedEquity
      .filter((l) => l.code === code)
      .flatMap((l) => ((l as AggregatedLine).localCodes ?? [l.code]).map((c) => `${l.entity}:${c}`));
    out.push({
      account: code, name: coa.get(code)?.name ?? code,
      amount: ms.reduce((t, m) => t.plus(m.amount), ZERO).neg(),
      localCodes: uniq(localCodes).sort(), sources: uniq(ms.flatMap((m) => m.sources)),
    });
  }
  return out.filter((x) => x.amount === null || !x.amount.isZero() || x.account.startsWith('3')).sort((a, b) => a.account.localeCompare(b.account));
}

/** Check 2 support: a non-zero consolidated TB difference within tolerance must be explained by an issue. */
function explainTbDifference(r: PipelineResult, tolerance: Decimal): void {
  const total = sumLines(r.consolidatedTb);
  if (!r.statements || total === null || total.isZero() || total.abs().gt(tolerance)) return;
  // Same difference as Check A? (summed in a different order, so allow decimal.js last-digit noise)
  const explained = r.issues.all().some((i) => i.code === 'ROUNDING_OPENING_EQUITY' && Decimal.isDecimal(i.details?.difference)
    && (i.details!.difference as Decimal).minus(total).abs().lt('1e-9'));
  if (explained) return;
  r.issues.assumed({
    code: 'TB_ROUNDING_DIFFERENCE',
    message: `Consolidated TB sums to ${total.toFixed(6)} (within ${tolerance.toString()}), from rounding of inputs at 2 dp`,
    sources: uniq(r.consolidatedTb.flatMap((x) => x.sources)).slice(0, 20),
    details: { difference: total },
  });
}

function buildControlFigures(r: PipelineResult, tolerance: Decimal): Record<string, ControlFigure> {
  const st = r.statements;
  const missing = (what: string): ControlFigure => ({ value: null, reason: `${what}: statements were not built (${r.statementsError ?? 'unknown'})`, sources: [] });
  const fromRows = (rows: { amount: Decimal; sources: string[] }[]): ControlFigure =>
    ({ value: rows.reduce((t, x) => t.plus(x.amount), ZERO), sources: uniq(rows.flatMap((x) => x.sources)) });
  const plRow = (name: string) => st?.profitAndLoss.find((x) => x.name === name);
  const fig = (f: Figure | undefined, name: string): ControlFigure =>
    !f ? { value: null, reason: `${name} not computed`, sources: [] } : { value: f.value, sources: f.sources, ...(f.value === null ? { reason: f.nullReason ?? 'missing' } : {}) };

  const cf: Record<string, ControlFigure> = {};
  cf.group_revenue = st ? fromRows(st.profitAndLoss.filter((x) => x.section === 'Revenue')) : missing('group_revenue');
  const pRow = (k: string, name: string) => { const x = plRow(name); cf[k] = x ? { value: x.amount, sources: x.sources } : missing(k); };
  pRow('group_profit', 'Profit for the year');
  pRow('profit_owners', 'Attributable to owners of the parent');
  pRow('profit_nci', 'Attributable to non-controlling interests');
  cf.goodwill_closing = fig(r.acquisition.goodwill_gbp_closing, 'goodwill_closing');
  const nciRow = st?.balanceSheet.find((x) => x.section === 'Equity' && x.account === '3400');
  cf.nci_closing = nciRow ? { value: nciRow.amount, sources: nciRow.sources } : missing('nci_closing');
  cf.translation_reserve_movement = st
    ? fromRows(st.rollforward.filter((m) => m.component === 'translation_reserve' && m.id !== 'opening'))
    : missing('translation_reserve_movement');
  // Totals as published (2 dp, balancing): total_equity is the balance-sheet figure.
  if (st) {
    const p = presentBalanceSheet(st.balanceSheet);
    const srcs = (sec: string) => uniq(st.balanceSheet.filter((x) => x.section === sec).flatMap((x) => x.sources));
    cf.total_assets = { value: p.totals.total_assets, sources: srcs('Assets') };
    cf.total_equity = { value: p.totals.total_equity, sources: uniq([...srcs('Assets'), ...srcs('Liabilities'), ...srcs('Equity')]) };
    if (!p.rounding.isZero() && !r.issues.all().some((i) => i.code === 'ROUNDING_OPENING_EQUITY')) {
      r.issues.assumed({
        code: 'ROUNDING_OPENING_EQUITY',
        message: `Rounded balance sheet: equity shown ${p.rounding.toFixed(2)} different from the rounded rollforward so it equals net assets; prior_year_group.csv is rounded to 2 dp`,
        sources: uniq(srcs('Equity')).slice(0, 10),
        details: { rounding: p.rounding },
      });
    }
  } else {
    cf.total_assets = missing('total_assets');
    cf.total_equity = missing('total_equity');
  }

  // SGD bank: from the entity adjustments (null when no closing rate exists).
  const sgdKey = Object.entries(r.config.figureNames).find(([, n]) => n === 'sgd_bank_gbp')?.[0];
  const sgd = r.adjusted.retranslations.find((x) => `${x.entity}:${x.localCode}` === sgdKey);
  cf.sgd_bank_gbp = sgd
    ? { value: sgd.closingGbp, sources: sgd.sources, ...(sgd.closingGbp === null ? { reason: sgd.nullReason ?? 'no closing rate' } : {}) }
    : { value: null, reason: `No foreign-currency balance found for ${sgdKey}`, sources: [] };

  // Intercompany difference: receivable at closing − payable as booked, split into causes.
  const credit = new Set(Object.values(r.config.inTransitAccounts).map((a) => a.credit));
  const recLines = r.translated.filter((l) => l.code === '1250');
  const payLines = r.local.filter((l) => credit.has(l.code));
  const inTransitLines = r.adjusted.adjustments.filter((l) => credit.has(l.code) && l.txnAmount !== undefined);
  const fxRetr = r.adjusted.retranslations.filter((x) => credit.has(x.code));
  const icSources = uniq([...recLines, ...payLines, ...inTransitLines].flatMap((l) => l.sources).concat(fxRetr.flatMap((x) => x.sources)));
  const rec = sumLines(recLines);
  const payBooked = payLines.some((l) => l.currency !== 'GBP') ? null : sumLines(payLines);
  const inTransit = sumLines(inTransitLines);
  const fx = fxRetr.some((x) => x.difference === null) ? null : fxRetr.reduce((t, x) => t.plus(x.difference!), ZERO);
  const total = rec === null || payBooked === null ? null : rec.plus(payBooked);
  cf['intercompany_difference.total'] = total === null
    ? { value: null, reason: 'Receivable or payable not available in GBP', sources: icSources }
    : { value: total, sources: icSources };
  cf['intercompany_difference.in_transit'] = inTransit === null ? { value: null, reason: 'In-transit amount missing', sources: icSources } : { value: inTransit.neg(), sources: icSources };
  cf['intercompany_difference.fx_retranslation'] = fx === null ? { value: null, reason: 'Retranslation difference missing', sources: icSources } : { value: fx.neg(), sources: icSources };
  if (total && inTransit && fx) {
    const unexplained = total.minus(inTransit.neg()).minus(fx.neg());
    if (unexplained.abs().gt(tolerance)) {
      r.issues.flagged({
        code: 'IC_DIFFERENCE_UNEXPLAINED',
        message: `Intercompany difference ${total.toFixed(2)} is not fully explained by in-transit and FX retranslation (unexplained ${unexplained.toFixed(2)})`,
        sources: icSources,
        details: { total, inTransit: inTransit.neg(), fxRetranslation: fx.neg(), unexplained },
      });
    }
  }
  return cf;
}
