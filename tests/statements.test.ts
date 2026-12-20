import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines, aggregate } from '../src/mapping.js';
import { postJournals } from '../src/journals.js';
import { applyEntityAdjustments } from '../src/entityAdjustments.js';
import { translateLines } from '../src/fx.js';
import { computeAcquisition, type Figure } from '../src/acquisition.js';
import { buildEliminations } from '../src/eliminations.js';
import { buildStatements, writeStatements } from '../src/statements.js';
import type { Line } from '../src/types.js';

const END = '2024-12-31';
const CURRENCIES = { US: 'USD', UK: 'GBP', IN: 'INR' };
const INVESTMENTS = { '1600': 'UK', '1610': 'IN' };
const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};

function realInputs() {
  const s = new IssuesLog();
  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: s }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: s }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: END,
      ctx: { entity: 'IN', currency: 'INR', issues: s },
    }),
  ];
  const tb = mapLines(raw, { ...MAPPING, issues: s });
  const je = postJournals({
    path: 'data/adjustments.json', overridesPath: 'config/overrides.json', mapping: MAPPING,
    currencies: CURRENCIES, tbLines: tb, periodStart: '2024-01-01', periodEnd: END, issues: s,
  });
  const local = [...tb, ...je.lines];
  const adjusted = applyEntityAdjustments({
    lines: local, entities: ['UK'], currencies: CURRENCIES,
    intercompanyPath: 'data/intercompany.csv', fxPath: 'data/fx_rates.csv', coaPath: 'data/group_coa.csv',
    periodEnd: END, inTransitAccounts: { UK: { debit: '6300', credit: '2150' } }, fxDifferenceAccount: '7300', issues: s,
  });
  const agg = aggregate(adjusted.lines);
  const translated: Line[] = [];
  const equity: Line[] = [];
  for (const e of ['US', 'UK', 'IN']) {
    const r = translateLines(agg.filter((l) => l.entity === e), e, { issues: s, periodEnd: END });
    translated.push(...r.translated);
    equity.push(...r.equity);
  }
  const { figures } = computeAcquisition({
    entity: 'IN', notePath: 'data/acquisition_note.md', entitiesPath: 'data/entities.csv', periodEnd: END,
    lines: local.filter((l) => l.entity === 'IN'), issues: s,
  });
  const elim = buildEliminations({ translated, equity, acquisition: figures, investments: INVESTMENTS, acquiredEntity: 'IN', issues: s });
  return { lines: elim.lines, localLines: agg as Line[], figures };
}

const INPUTS = realInputs();

function run(o: { priorYearPath?: string; acquisition?: Record<string, Figure> } = {}) {
  const issues = new IssuesLog();
  const call = () => buildStatements({
    lines: INPUTS.lines, localLines: INPUTS.localLines, acquisition: o.acquisition ?? INPUTS.figures,
    investments: INVESTMENTS, acquiredEntity: 'IN',
    priorYearPath: o.priorYearPath ?? 'data/prior_year_group.csv', coaPath: 'data/group_coa.csv', entitiesPath: 'data/entities.csv',
    periodEnd: END, currencies: CURRENCIES, issues,
  });
  return { call, issues };
}

const f2 = (d: Decimal | null | undefined) => d?.toFixed(2) ?? null;

describe('buildStatements (real data)', () => {
  const { call, issues } = run();
  const st = call();
  const mv = (id: string) => st.rollforward.filter((m) => m.id === id);
  const comp = (id: string, c: string) => f2(mv(id).find((m) => m.component === c)?.amount);

  it('rollforward movements', () => {
    expect(comp('opening', 'share_capital')).toBe('1250000.00');
    expect(comp('opening', 'retained_earnings')).toBe('12604747.93');
    expect(comp('opening', 'translation_reserve')).toBe('412350.00');
    expect(comp('opening', 'nci')).toBe('0.00');
    expect(comp('profit', 'retained_earnings')).toBe('2744660.38');
    expect(comp('profit', 'nci')).toBe('70042.43');
    expect(comp('translation_US', 'translation_reserve')).toBe('154486.88');
    expect(comp('translation_IN', 'translation_reserve')).toBe('-86660.68');
    expect(comp('translation_IN', 'nci')).toBe('-21665.17');
    expect(comp('translation_goodwill', 'translation_reserve')).toBe('-23944.83');
    expect(comp('nci_acquisition', 'nci')).toBe('1285958.29');
    for (const m of st.rollforward) expect(m.sources.length).toBeGreaterThan(0);
  });

  it('closing equity', () => {
    expect(f2(st.closingEquity['3100'])).toBe('1250000.00');
    expect(f2(st.closingEquity['3200'])).toBe('15349408.31');
    expect(f2(st.closingEquity['3300'])).toBe('456231.37');
    expect(f2(st.closingEquity['3400'])).toBe('1334335.55');
    const closing = st.changesInEquity.at(-1)!;
    expect(f2(closing.owners_total)).toBe('17055639.68');
    expect(f2(closing.total)).toBe('18389975.23');
  });

  it('Check A: within 0.01 → one ROUNDING_OPENING_EQUITY (assumed), nothing else', () => {
    expect(st.checks.a.difference.abs().lte('0.01')).toBe(true);
    expect(st.checks.a.difference.toFixed(4)).toBe('-0.0069');
    expect(issues.all().map((i) => [i.code, i.action])).toEqual([['ROUNDING_OPENING_EQUITY', 'assumed']]);
    expect(issues.all()[0]!.sources).toContain('prior_year_group.csv:3');
  });

  it('Check B: rollforward NCI equals nci_closing_gbp exactly', () => {
    expect(st.checks.b.rollforward.equals(INPUTS.figures.nci_closing_gbp!.value!)).toBe(true);
  });

  it('final TB: no 3999, equity at closing figures, sums to the Check A difference', () => {
    expect(st.finalTb.some((l) => l.code === '3999')).toBe(false);
    const eq = (c: string) => st.finalTb.find((l) => l.code === c)!.amount!;
    expect(f2(eq('3200').neg())).toBe('15349408.31');
    expect(f2(eq('3400').neg())).toBe('1334335.55');
    const total = st.finalTb.reduce((t, l) => t.plus(l.amount!), new Decimal(0));
    expect(total.minus(st.checks.a.difference).abs().lt('0.000001')).toBe(true);
  });

  it('profit and loss', () => {
    const row = (name: string) => st.profitAndLoss.find((r) => r.name === name)!;
    expect(f2(row('Profit for the year').amount)).toBe('2814702.81');
    expect(f2(row('Attributable to owners of the parent').amount)).toBe('2744660.38');
    expect(f2(row('Attributable to non-controlling interests').amount)).toBe('70042.43');
    const accts = st.profitAndLoss.map((r) => r.account);
    expect(accts).toEqual(expect.arrayContaining(['4100', '7300']));
    expect(accts).not.toContain('4200');
    expect(accts).not.toContain('6300');
  });

  it('balance sheet', () => {
    const acct = (a: string) => st.balanceSheet.find((r) => r.account === a);
    expect(f2(acct('1700')!.amount)).toBe('1375815.07');
    expect(f2(acct('3400')!.amount)).toBe('1334335.55');
    for (const a of ['1250', '2150', '1600', '1610', '3999']) expect(acct(a)).toBeUndefined();
    const total = (n: string) => f2(st.balanceSheet.find((r) => r.name === n)!.amount);
    expect(total('Net assets')).toBe('18389975.22');
    expect(total('Total equity')).toBe('18389975.23');
    for (const r of [...st.balanceSheet, ...st.profitAndLoss]) expect(r.sources.length).toBeGreaterThan(0);
  });

  it('writes the three CSVs (2 dp), no clearing account anywhere', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'st-')), 'out');
    writeStatements(st, dir);
    expect(readdirSync(dir).sort()).toEqual(['balance_sheet.csv', 'changes_in_equity.csv', 'profit_and_loss.csv']);
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text).not.toContain('3999');
      expect(text.toLowerCase()).not.toContain('equity to rollforward');
    }
    const cie = parse(readFileSync(join(dir, 'changes_in_equity.csv'), 'utf8'), { columns: true }) as Record<string, string>[];
    expect(Object.keys(cie[0]!)).toEqual(['line', 'share_capital', 'retained_earnings', 'translation_reserve', 'owners_total', 'nci', 'total', 'sources']);
    expect(cie).toHaveLength(7);
    expect(cie.at(-1)!.total).toBe('18389975.23');
    const pl = parse(readFileSync(join(dir, 'profit_and_loss.csv'), 'utf8'), { columns: true }) as Record<string, string>[];
    expect(Object.keys(pl[0]!)).toEqual(['section', 'account', 'name', 'amount', 'sources']);
    expect(pl.find((r) => r.name === 'Profit for the year')!.amount).toBe('2814702.81');
  });
});

// ---------- guards ----------

function priorYear(edit: (rows: string[]) => string[]) {
  const lines = readFileSync('data/prior_year_group.csv', 'utf8').trim().split('\n');
  const p = join(mkdtempSync(join(tmpdir(), 'py-')), 'prior_year_group.csv');
  writeFileSync(p, edit(lines).join('\n') + '\n');
  return p;
}

describe('buildStatements guards', () => {
  it('opening off by 1.00 → CHECK_A_FAILED and the run fails', () => {
    const { call, issues } = run({ priorYearPath: priorYear((r) => r.map((x) => x.replace('12604747.93', '12604748.93'))) });
    expect(call).toThrow(/Check A/);
    expect(issues.all().map((i) => i.code)).toContain('CHECK_A_FAILED');
  });

  it('opening off by 0.004 (still within 0.01) → ROUNDING_OPENING_EQUITY, no throw', () => {
    const { call, issues } = run({ priorYearPath: priorYear((r) => r.map((x) => x.replace('12604747.93', '12604747.926'))) });
    expect(call).not.toThrow();
    expect(issues.all().map((i) => i.code)).toEqual(['ROUNDING_OPENING_EQUITY']);
  });

  it('nci_closing_gbp differs from rollforward → CHECK_B_FAILED and the run fails', () => {
    const fig = INPUTS.figures.nci_closing_gbp!;
    const { call, issues } = run({ acquisition: { ...INPUTS.figures, nci_closing_gbp: { ...fig, value: fig.value!.plus('0.01') } } });
    expect(call).toThrow(/Check B/);
    expect(issues.all().map((i) => i.code)).toContain('CHECK_B_FAILED');
  });

  it('missing prior-year row → STATEMENTS_INPUT_MISSING and the run fails', () => {
    const { call, issues } = run({ priorYearPath: priorYear((r) => r.filter((x) => !x.startsWith('3300'))) });
    expect(call).toThrow();
    expect(issues.all().map((i) => i.code)).toContain('STATEMENTS_INPUT_MISSING');
  });
});
