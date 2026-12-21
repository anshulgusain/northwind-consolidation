import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import type { IssuesLog } from './issues.js';
import type { Figure } from './acquisition.js';
import { loadEntity } from './acquisition.js';
import { loadGroupCoa, aggregate } from './mapping.js';
import { getRate, DEFAULT_PL_RATE_TYPES } from './fx.js';
import { readCsv, parseMoney, source } from './parsers/csv.js';

// ---------- types ----------

export type Component = 'share_capital' | 'retained_earnings' | 'translation_reserve' | 'nci';
const COMPONENTS: Component[] = ['share_capital', 'retained_earnings', 'translation_reserve', 'nci'];
const ACCOUNT: Record<Component, '3100' | '3200' | '3300' | '3400'> = {
  share_capital: '3100', retained_earnings: '3200', translation_reserve: '3300', nci: '3400',
};

/** One component of one rollforward row. Amount is credit positive. */
export interface Movement {
  id: string;
  label: string;
  component: Component;
  amount: Decimal;
  sources: string[];
}

export interface StatementRow {
  section: string;
  account: string;
  name: string;
  amount: Decimal;
  sources: string[];
}

export interface CieRow {
  line: string;
  share_capital: Decimal;
  retained_earnings: Decimal;
  translation_reserve: Decimal;
  owners_total: Decimal;
  nci: Decimal;
  total: Decimal;
  sources: string[];
}

export interface StatementsOptions {
  /** buildEliminations(...).lines: GBP, including the clearing account and ELIM 3400. */
  lines: Line[];
  /** Aggregated local-currency lines for all entities (before translation). */
  localLines: Line[];
  acquisition: Record<string, Figure>;
  investments: Record<string, string>;
  acquiredEntity: string;
  priorYearPath: string;
  coaPath: string;
  entitiesPath: string;
  fxPath?: string;
  periodEnd: string;
  currencies: Record<string, string>;
  clearingAccount?: string;
  tolerance?: Decimal;
  issues: IssuesLog;
}

export interface Statements {
  rollforward: Movement[];
  closingEquity: Record<'3100' | '3200' | '3300' | '3400', Decimal>;
  finalTb: Line[];
  profitAndLoss: StatementRow[];
  balanceSheet: StatementRow[];
  changesInEquity: CieRow[];
  checks: { a: { difference: Decimal }; b: { rollforward: Decimal; acquisition: Decimal } };
}

const ZERO = new Decimal(0);
const uniq = (xs: string[]) => [...new Set(xs)];
const sum = (ls: Line[]) => ls.reduce((t, l) => t.plus(l.amount!), ZERO);
const isPl = (l: Line) => /^[4-8]/.test(l.code);
const isBs = (l: Line) => /^[12]/.test(l.code);

/** Thrown when Check A/B fails or a required input is missing; the issue is logged first. */
export class StatementsError extends Error {}

// ---------- build ----------

/**
 * Group equity rollforward (policy 2: equity at historical rates) from prior_year_group.csv,
 * Check A (TB vs rollforward, within tolerance) and Check B (NCI vs acquisition.ts),
 * then P&L, balance sheet and changes in equity. Full precision; rounding happens only on write.
 */
export function buildStatements(opts: StatementsOptions): Statements {
  const { issues } = opts;
  const clearing = opts.clearingAccount ?? '3999';
  const tolerance = opts.tolerance ?? new Decimal('0.01');
  const coa = loadGroupCoa(opts.coaPath);
  const fail = (code: string, message: string, sources: string[], details?: Record<string, unknown>): never => {
    issues.blocked({ code, message, sources: sources.length ? sources : ['statements'], ...(details ? { details } : {}) });
    throw new StatementsError(message);
  };
  const fig = (name: string): Figure => {
    const f = opts.acquisition[name];
    if (!f || f.value === null) return fail('STATEMENTS_INPUT_MISSING', `Acquisition figure ${name} is missing`, f?.sources ?? []);
    return f;
  };

  // Opening equity.
  const opening = new Map<string, { amount: Decimal; source: string; asOf: string }>();
  for (const { row, line } of readCsv(opts.priorYearPath)) {
    const amt = parseMoney(row.amount_gbp);
    const src = source(opts.priorYearPath, line);
    if (!row.group_account || amt === null) fail('STATEMENTS_INPUT_MISSING', `Invalid prior-year row at ${src}`, [src]);
    opening.set(row.group_account!, { amount: amt!, source: src, asOf: row.as_of ?? '' });
  }
  for (const c of COMPONENTS) {
    if (!opening.has(ACCOUNT[c])) fail('STATEMENTS_INPUT_MISSING', `prior_year_group.csv has no row for ${ACCOUNT[c]}`, []);
  }
  const openingDate = opening.get('3100')!.asOf;

  type Row = { id: string; label: string; amounts: Partial<Record<Component, Decimal>>; sources: string[] };
  const rows: Row[] = [];
  rows.push({
    id: 'opening', label: `Opening balance ${openingDate}`,
    amounts: Object.fromEntries(COMPONENTS.map((c) => [c, opening.get(ACCOUNT[c])!.amount])),
    sources: COMPONENTS.map((c) => opening.get(ACCOUNT[c])!.source),
  });

  // Profit.
  const groupLines = opts.lines.filter((l) => !l.code.startsWith('3'));
  const plLines = groupLines.filter(isPl);
  if (plLines.some((l) => l.amount === null) || groupLines.some((l) => l.amount === null)) {
    fail('STATEMENTS_INPUT_MISSING', 'A consolidated line has no amount; statements cannot be built', groupLines.filter((l) => l.amount === null).flatMap((l) => l.sources));
  }
  const profit = sum(plLines).neg();
  const nciProfit = fig('nci_profit_share_gbp');
  rows.push({
    id: 'profit', label: 'Profit for the year',
    amounts: { retained_earnings: profit.minus(nciProfit.value!), nci: nciProfit.value! },
    sources: uniq([...plLines.flatMap((l) => l.sources), ...nciProfit.sources]),
  });

  // Translation: entities held all year in a foreign currency (net assets excl. investments).
  const acq = loadEntity(opts.entitiesPath, opts.acquiredEntity);
  let openingRecomputed = ZERO;
  const openingRecomputedSources: string[] = [];
  let investmentRounding = ZERO;
  for (const [entity, cur] of Object.entries(opts.currencies)) {
    if (entity === opts.acquiredEntity) continue;
    const local = opts.localLines.filter((l) => l.entity === entity);
    if (local.some((l) => l.amount === null)) fail('STATEMENTS_INPUT_MISSING', `${entity} has a line with no amount`, local.filter((l) => l.amount === null).flatMap((l) => l.sources));
    const eqLines = local.filter((l) => l.code.startsWith('3'));
    const invOpenLines = local.filter((l) => opts.investments[l.code] !== undefined && opts.investments[l.code] !== opts.acquiredEntity);
    const invYearLines = local.filter((l) => opts.investments[l.code] === opts.acquiredEntity);
    const eq = sum(eqLines).neg();
    const profitLocal = sum(local.filter(isPl)).neg();
    const invOpen = sum(invOpenLines);
    const invYear = sum(invYearLines);
    const openEx = eq.minus(invOpen);
    const rateSrc = (type: string, asOf?: string) => {
      const r = getRate('GBP', cur, type, { issues, entity, ...(opts.fxPath ? { path: opts.fxPath } : {}), ...(asOf ? { asOf } : {}) });
      return r ?? fail('STATEMENTS_INPUT_MISSING', `No ${type} GBP/${cur} rate for ${entity}`, []);
    };
    const rOpen = rateSrc('opening', openingDate);
    openingRecomputed = openingRecomputed.plus(openEx.div(rOpen.rate));
    openingRecomputedSources.push(...eqLines.flatMap((l) => l.sources), ...invOpenLines.flatMap((l) => l.sources), ...rOpen.sources);
    if (cur === 'GBP') continue;

    const plType = DEFAULT_PL_RATE_TYPES[entity] ?? fail('STATEMENTS_INPUT_MISSING', `No P&L rate type for ${entity}`, []);
    const rAvg = rateSrc(plType);
    const rClose = rateSrc('closing', opts.periodEnd);
    let outflow = ZERO;
    const spotSources: string[] = [];
    if (!invYear.isZero()) {
      if (!acq?.acquisitionDate) fail('STATEMENTS_INPUT_MISSING', `Acquisition date for ${opts.acquiredEntity} unknown`, []);
      const rSpot = rateSrc('spot', acq!.acquisitionDate!);
      outflow = invYear.div(rSpot.rate);
      spotSources.push(...rSpot.sources);
      const cons = opts.acquisition.consideration_inr?.value;
      const spotInr = opts.acquisition.rate_spot?.value;
      if (cons && spotInr) investmentRounding = outflow.minus(cons.div(spotInr));
    }
    const closeEx = openEx.plus(profitLocal).minus(invYear);
    const diff = closeEx.div(rClose.rate).minus(openEx.div(rOpen.rate).plus(profitLocal.div(rAvg.rate)).minus(outflow));
    rows.push({
      id: `translation_${entity}`, label: `Translation difference: ${entity} net assets`,
      amounts: { translation_reserve: diff },
      sources: uniq([...eqLines, ...invOpenLines, ...invYearLines, ...local.filter(isPl)].flatMap((l) => l.sources)
        .concat(rOpen.sources, rAvg.sources, rClose.sources, spotSources)),
    });
  }

  // Translation: acquired entity (owners/NCI) and goodwill (owners only), from acquisition.ts.
  const own = fig('owners_translation_diff_gbp');
  const nciT = fig('nci_translation_diff_gbp');
  const gwT = fig('goodwill_translation_diff_gbp');
  rows.push({
    id: `translation_${opts.acquiredEntity}`, label: `Translation difference: ${opts.acquiredEntity} net assets`,
    amounts: { translation_reserve: own.value!, nci: nciT.value! }, sources: uniq([...own.sources, ...nciT.sources]),
  });
  rows.push({ id: 'translation_goodwill', label: 'Translation difference: goodwill', amounts: { translation_reserve: gwT.value! }, sources: gwT.sources });
  const nciAcq = fig('nci_acquisition_gbp');
  rows.push({ id: 'nci_acquisition', label: `Non-controlling interest on acquisition of ${opts.acquiredEntity}`, amounts: { nci: nciAcq.value! }, sources: nciAcq.sources });

  const rollforward: Movement[] = rows.flatMap((r) =>
    COMPONENTS.filter((c) => r.amounts[c] !== undefined).map((c) => ({ id: r.id, label: r.label, component: c, amount: r.amounts[c]!, sources: uniq(r.sources) })));
  const total = (c: Component, ms = rollforward) => ms.filter((m) => m.component === c).reduce((t, m) => t.plus(m.amount), ZERO);

  // Check A: TB net assets before profit vs rollforward equity before profit.
  const tbBefore = sum(groupLines);
  const rfBefore = rollforward.filter((m) => m.id !== 'profit').reduce((t, m) => t.plus(m.amount), ZERO);
  const difference = tbBefore.minus(rfBefore);
  const priorTotal = COMPONENTS.reduce((t, c) => t.plus(opening.get(ACCOUNT[c])!.amount), ZERO);
  const aSources = uniq(COMPONENTS.map((c) => opening.get(ACCOUNT[c])!.source));
  if (difference.abs().gt(tolerance)) {
    fail('CHECK_A_FAILED', `Check A failed: TB net assets before profit ${tbBefore.toFixed(2)} vs rollforward equity before profit ${rfBefore.toFixed(2)} (difference ${difference.toString()})`,
      aSources, { tbBefore, rfBefore, difference, tolerance });
  }
  if (!difference.isZero()) {
    issues.assumed({
      code: 'ROUNDING_OPENING_EQUITY',
      message: `TB and equity rollforward differ by ${difference.toFixed(6)} (within ${tolerance.toString()}): prior_year_group.csv is rounded to 2 dp (recomputed opening ${openingRecomputed.toFixed(6)} vs ${priorTotal.toFixed(2)}), and the parent's investment is recorded to the cent (${investmentRounding.toFixed(6)} vs consideration at spot)`,
      sources: uniq([...aSources, ...openingRecomputedSources]),
      details: { difference, tbBefore, rfBefore, openingRecomputed, priorYearTotal: priorTotal, openingRounding: priorTotal.minus(openingRecomputed), investmentRounding },
    });
  }

  // Check B: rollforward NCI = NCI closing from acquisition.ts.
  const nciRf = total('nci');
  const nciClosing = fig('nci_closing_gbp');
  if (!nciRf.equals(nciClosing.value!)) {
    fail('CHECK_B_FAILED', `Check B failed: rollforward NCI ${nciRf.toString()} ≠ nci_closing_gbp ${nciClosing.value!.toString()}`, nciClosing.sources, { rollforward: nciRf, acquisition: nciClosing.value! });
  }

  const closingEquity = Object.fromEntries(COMPONENTS.map((c) => [ACCOUNT[c], total(c)])) as Statements['closingEquity'];
  const compSources = (c: Component) => uniq(rollforward.filter((m) => m.component === c).flatMap((m) => m.sources));

  // Final (post-closing) TB: BS lines by group code + equity from the rollforward. No clearing account.
  const bsAgg = aggregate(groupLines.filter(isBs).map((l) => ({ ...l, entity: 'GROUP' })))
    .filter((l) => !l.amount!.isZero())
    .sort((a, b) => a.code.localeCompare(b.code));
  const finalTb: Line[] = [
    ...bsAgg.map((l) => ({ entity: 'GROUP', code: l.code, name: coa.get(l.code)?.name, currency: 'GBP', amount: l.amount, sources: l.sources })),
    ...COMPONENTS.map((c) => ({ entity: 'GROUP', code: ACCOUNT[c], name: coa.get(ACCOUNT[c])?.name, currency: 'GBP', amount: total(c).neg(), sources: compSources(c) })),
  ];
  if (finalTb.some((l) => l.code === clearing)) throw new StatementsError(`Clearing account ${clearing} remains in the final TB`);

  // P&L.
  const plAgg = aggregate(plLines.map((l) => ({ ...l, entity: 'GROUP' }))).filter((l) => !l.amount!.isZero()).sort((a, b) => a.code.localeCompare(b.code));
  const profitSources = uniq(plLines.flatMap((l) => l.sources));
  const profitAndLoss: StatementRow[] = [
    ...plAgg.map((l) => ({ section: coa.get(l.code)?.accountType ?? 'P&L', account: l.code, name: coa.get(l.code)?.name ?? l.code, amount: l.amount!.neg(), sources: l.sources })),
    { section: 'Total', account: '', name: 'Profit for the year', amount: profit, sources: profitSources },
    { section: 'Total', account: '', name: 'Attributable to owners of the parent', amount: profit.minus(nciProfit.value!), sources: uniq([...profitSources, ...nciProfit.sources]) },
    { section: 'Total', account: '', name: 'Attributable to non-controlling interests', amount: nciProfit.value!, sources: nciProfit.sources },
  ];

  // Balance sheet.
  const balanceSheet: StatementRow[] = [];
  for (const l of bsAgg) {
    const type = coa.get(l.code)?.accountType ?? '';
    const section = type === 'Asset' ? 'Assets' : 'Liabilities';
    balanceSheet.push({ section, account: l.code, name: coa.get(l.code)?.name ?? l.code, amount: section === 'Assets' ? l.amount! : l.amount!.neg(), sources: l.sources });
  }
  balanceSheet.sort((a, b) => (a.section === b.section ? a.account.localeCompare(b.account) : a.section === 'Assets' ? -1 : 1));
  const netAssets = sum(bsAgg);
  balanceSheet.push({ section: 'Total', account: '', name: 'Net assets', amount: netAssets, sources: uniq(bsAgg.flatMap((l) => l.sources)) });
  for (const c of COMPONENTS) balanceSheet.push({ section: 'Equity', account: ACCOUNT[c], name: coa.get(ACCOUNT[c])?.name ?? ACCOUNT[c], amount: total(c), sources: compSources(c) });
  balanceSheet.push({ section: 'Total', account: '', name: 'Total equity', amount: COMPONENTS.reduce((t, c) => t.plus(total(c)), ZERO), sources: uniq(rollforward.flatMap((m) => m.sources)) });

  // Changes in equity.
  const cie = (line: string, a: Partial<Record<Component, Decimal>>, sources: string[]): CieRow => {
    const g = (c: Component) => a[c] ?? ZERO;
    const owners = g('share_capital').plus(g('retained_earnings')).plus(g('translation_reserve'));
    return {
      line, share_capital: g('share_capital'), retained_earnings: g('retained_earnings'), translation_reserve: g('translation_reserve'),
      owners_total: owners, nci: g('nci'), total: owners.plus(g('nci')), sources: uniq(sources),
    };
  };
  const changesInEquity: CieRow[] = [
    ...rows.map((r) => cie(r.label, r.amounts, r.sources)),
    cie(`Closing balance ${opts.periodEnd}`, Object.fromEntries(COMPONENTS.map((c) => [c, total(c)])), rollforward.flatMap((m) => m.sources)),
  ];

  return {
    rollforward, closingEquity, finalTb, profitAndLoss, balanceSheet, changesInEquity,
    checks: { a: { difference }, b: { rollforward: nciRf, acquisition: nciClosing.value! } },
  };
}

// ---------- write (policy 7: round only here) ----------

const DATA_DIR = resolve(process.cwd(), 'data');
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

export function writeStatements(st: Statements, dir = 'output', clearingAccount = '3999'): string[] {
  const target = resolve(dir);
  const rel = relative(DATA_DIR, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`Refusing to write into data/: ${target}`);
  mkdirSync(target, { recursive: true });

  const rowsCsv = (rows: StatementRow[]) => [
    'section,account,name,amount,sources',
    ...rows.map((r) => [q(r.section), r.account, q(r.name), r.amount.toFixed(2), q(r.sources.join('; '))].join(',')),
  ].join('\n') + '\n';
  const cieCsv = [
    'line,share_capital,retained_earnings,translation_reserve,owners_total,nci,total,sources',
    ...st.changesInEquity.map((r) => [q(r.line), r.share_capital.toFixed(2), r.retained_earnings.toFixed(2), r.translation_reserve.toFixed(2),
      r.owners_total.toFixed(2), r.nci.toFixed(2), r.total.toFixed(2), q(r.sources.join('; '))].join(',')),
  ].join('\n') + '\n';

  const files: [string, string][] = [
    ['profit_and_loss.csv', rowsCsv(st.profitAndLoss)],
    ['balance_sheet.csv', rowsCsv(st.balanceSheet)],
    ['changes_in_equity.csv', cieCsv],
  ];
  if ([...st.profitAndLoss, ...st.balanceSheet].some((r) => r.account === clearingAccount) || st.finalTb.some((l) => l.code === clearingAccount)) {
    throw new Error(`Clearing account ${clearingAccount} would appear in the statements`);
  }
  return files.map(([name, text]) => {
    const p = join(target, name);
    writeFileSync(p, text, 'utf8');
    return p;
  });
}
