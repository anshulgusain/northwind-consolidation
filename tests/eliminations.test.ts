import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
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
import { buildEliminations, writeEliminationsCsv } from '../src/eliminations.js';
import type { Line } from '../src/types.js';

const END = '2024-12-31';
const CURRENCIES = { US: 'USD', UK: 'GBP', IN: 'INR' };
const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};
const INVESTMENTS = { '1600': 'UK', '1610': 'IN' };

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
  return { translated, equity, figures };
}

const sum = (ls: Line[]) => ls.reduce((t, l) => t.plus(l.amount!), new Decimal(0));
const f2 = (d: Decimal) => d.toFixed(2);

describe('buildEliminations (real data)', () => {
  const { translated, equity, figures } = realInputs();
  const issues = new IssuesLog();
  const res = buildEliminations({ translated, equity, acquisition: figures, investments: INVESTMENTS, acquiredEntity: 'IN', issues });
  const entry = (id: string) => res.entries.find((e) => e.id === id)!;
  const amounts = (id: string) => Object.fromEntries(entry(id).lines.map((l) => [l.code, f2(l.amount!)]));
  const total = (code: string) => sum(res.lines.filter((l) => l.code === code));

  it('E1: US investment in UK against UK equity, residual to 3999', () => {
    expect(amounts('E1')).toEqual({ '1600': '-1013567.44', '3999': '1013567.44' });
  });

  it('E2: investment in India, goodwill at closing, NCI at acquisition, residual to 3999', () => {
    expect(amounts('E2')).toEqual({ '1610': '-6603649.98', '1700': '1375815.07', '3400': '-1285958.29', '3999': '6513793.20' });
  });

  it('E3: IC receivable vs payable', () => {
    expect(amounts('E3')).toEqual({ '2150': '510774.14', '1250': '-510774.14' });
  });

  it('E4: IC fee income vs expense, difference to 7300', () => {
    expect(amounts('E4')).toEqual({ '4200': '500782.47', '6300': '-498816.26', '7300': '-1966.21' });
  });

  it('every entry balances exactly and at 2 dp', () => {
    expect(res.entries.map((e) => e.id)).toEqual(['E1', 'E2', 'E3', 'E4']);
    for (const e of res.entries) {
      expect(sum(e.lines).isZero()).toBe(true);
      expect(e.lines.reduce((t, l) => t.plus(l.amount!.toFixed(2)), new Decimal(0)).isZero()).toBe(true);
      expect(e.reason.length).toBeGreaterThan(0);
      for (const l of e.lines) {
        expect(l.entity).toBe('ELIM');
        expect(l.currency).toBe('GBP');
        expect(l.sources.length).toBeGreaterThan(0);
      }
    }
  });

  it('3999 clearing totals 7,527,360.64; eliminated accounts are zero', () => {
    expect(f2(total('3999'))).toBe('7527360.64');
    for (const code of ['1250', '2150', '4200', '6300', '1600', '1610']) expect(total(code).isZero()).toBe(true);
  });

  it('all entity 3xxx removed; only ELIM 3400/3999 remain', () => {
    expect(res.lines.filter((l) => l.code.startsWith('3') && l.entity !== 'ELIM')).toHaveLength(0);
    expect([...new Set(res.lines.filter((l) => l.code.startsWith('3')).map((l) => l.code))].sort()).toEqual(['3400', '3999']);
    expect(res.removedEquity.map((l) => `${l.entity}:${l.code}`).sort()).toEqual(['IN:3100', 'IN:3200', 'UK:3100', 'UK:3200', 'US:3100', 'US:3200']);
  });

  it('total of lines unchanged by eliminations (= translated total)', () => {
    expect(f2(sum(res.lines))).toBe(f2(sum(translated)));
    expect(f2(sum(res.lines))).toBe('21816674.76');
  });

  it('entries carry the source rows they eliminate', () => {
    expect(entry('E1').sources).toEqual(expect.arrayContaining(['tb_us.csv:9', 'tb_uk.csv:14', 'tb_uk.csv:15']));
    expect(entry('E2').sources).toEqual(expect.arrayContaining(['tb_us.csv:10', 'acquisition_note.md:5', 'fx_rates.csv:6', 'tb_in.csv:12']));
    expect(entry('E3').sources).toEqual(expect.arrayContaining(['tb_us.csv:4', 'tb_uk.csv:10', 'intercompany.csv:6']));
    expect(entry('E4').sources).toEqual(expect.arrayContaining(['tb_us.csv:19', 'tb_uk.csv:22']));
  });

  it('no issues on real data', () => {
    expect(issues.all()).toEqual([]);
  });

  it('writes eliminations.csv (entry lines + EQ rows with blank amount)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'elim-')), 'out', 'eliminations.csv');
    writeEliminationsCsv(res.entries, res.removedEquity, path);
    const rows = parse(readFileSync(path, 'utf8'), { columns: true }) as Record<string, string>[];
    expect(Object.keys(rows[0]!)).toEqual(['entry_id', 'account', 'amount', 'sources', 'reason']);
    const lineCount = res.entries.reduce((n, e) => n + e.lines.length, 0);
    expect(rows.filter((r) => r.entry_id !== 'EQ')).toHaveLength(lineCount);
    const eq = rows.filter((r) => r.entry_id === 'EQ');
    expect(eq).toHaveLength(6);
    for (const r of eq) expect(r.amount).toBe('');
    expect(rows.find((r) => r.entry_id === 'E2' && r.account === '1700')!.amount).toBe('1375815.07');
    expect(rows.find((r) => r.entry_id === 'E1')!.sources).toContain('tb_us.csv:9');
  });
});

// ---------- fixtures ----------

const L = (entity: string, code: string, amt: string, currency = 'GBP'): Line =>
  ({ entity, code, currency, amount: new Decimal(amt), sources: [`tb_${entity.toLowerCase()}.csv:${code}`] });
const F = (v: string | null, sources = ['acq']): Figure => (v === null ? { value: null, currency: 'GBP', sources, nullReason: 'missing' } : { value: new Decimal(v), currency: 'GBP', sources });
const ACQ = { goodwill_gbp_closing: F('30'), nci_acquisition_gbp: F('20') };

function run(o: { translated?: Line[]; equity?: Line[]; acquisition?: Record<string, Figure> } = {}) {
  const issues = new IssuesLog();
  const res = buildEliminations({
    translated: o.translated ?? [L('US', '1600', '100'), L('US', '1610', '200'), L('US', '1250', '50'), L('UK', '2150', '-50'), L('US', '4200', '-40'), L('UK', '6300', '39')],
    equity: o.equity ?? [L('US', '3100', '-500', 'USD'), L('UK', '3100', '-100'), L('IN', '3100', '-900', 'INR')],
    acquisition: o.acquisition ?? ACQ, investments: INVESTMENTS, acquiredEntity: 'IN', issues,
  });
  return { ...res, issues, codes: issues.all().map((i) => i.code) };
}

describe('buildEliminations guards', () => {
  it('IC receivable ≠ payable → IC_ELIM_DIFFERENCE (blocked), E3 not posted, no plug', () => {
    const r = run({ translated: [L('US', '1600', '100'), L('US', '1610', '200'), L('US', '1250', '50'), L('UK', '2150', '-49.99'), L('US', '4200', '-40'), L('UK', '6300', '40')] });
    expect(r.entries.map((e) => e.id)).not.toContain('E3');
    expect(r.issues.all().find((i) => i.code === 'IC_ELIM_DIFFERENCE')).toMatchObject({ action: 'blocked' });
    expect(sum(r.lines.filter((l) => l.code === '1250')).equals(50)).toBe(true);
    expect(sum(r.lines.filter((l) => l.code === '2150')).equals('-49.99')).toBe(true);
  });

  it('fee difference goes exactly to 7300', () => {
    const r = run();
    const e4 = r.entries.find((e) => e.id === 'E4')!;
    // income -40 + expense 39 = net credit 1 → stays in P&L as a 7300 credit
    expect(e4.lines.find((l) => l.code === '7300')!.amount!.equals(-1)).toBe(true);
  });

  it('null goodwill → E2 not posted, ELIM_INPUT_MISSING', () => {
    const r = run({ acquisition: { goodwill_gbp_closing: F(null), nci_acquisition_gbp: F('20') } });
    expect(r.entries.map((e) => e.id)).not.toContain('E2');
    expect(r.codes).toContain('ELIM_INPUT_MISSING');
    expect(sum(r.lines.filter((l) => l.code === '1610')).equals(200)).toBe(true);
  });

  it('missing investment line → ELIM_INPUT_MISSING, E1 not posted', () => {
    const r = run({ translated: [L('US', '1610', '200'), L('US', '1250', '50'), L('UK', '2150', '-50'), L('US', '4200', '-40'), L('UK', '6300', '40')] });
    expect(r.entries.map((e) => e.id)).not.toContain('E1');
    expect(r.codes).toContain('ELIM_INPUT_MISSING');
  });

  it('stray 3xxx in translated is removed and listed', () => {
    const r = run({ translated: [L('US', '1600', '100'), L('US', '1610', '200'), L('UK', '3200', '-7'), L('US', '1250', '50'), L('UK', '2150', '-50'), L('US', '4200', '-40'), L('UK', '6300', '40')] });
    expect(r.lines.some((l) => l.entity === 'UK' && l.code === '3200')).toBe(false);
    expect(r.removedEquity.some((l) => l.entity === 'UK' && l.code === '3200')).toBe(true);
  });

  it('refuses to write the CSV into data/', () => {
    const r = run();
    expect(() => writeEliminationsCsv(r.entries, r.removedEquity, 'data/eliminations.csv')).toThrow();
  });
});
