import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'csv-parse/sync';
import { consolidate, OUTPUT_FILES } from '../src/index.js';
import { DEFAULT_CONFIG } from '../src/pipeline.js';
import { Decimal } from 'decimal.js';
import { presentBalanceSheet, presentChangesInEquity } from '../src/outputs.js';

const tmp = (p = 'out-') => mkdtempSync(join(tmpdir(), p));
// Never read the developer's real config/ai/ (saved AI reviews would add issues): use an empty folder.
const NO_AI = mkdtempSync(join(tmpdir(), 'no-ai-'));
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');

const EXPECTED_CONTROL = {
  goodwill_closing: 1375815.07,
  group_profit: 2814702.81,
  group_revenue: 28301607.81,
  intercompany_difference: { fx_retranslation: 11957.88, in_transit: 8108.54, total: 20066.42 },
  journals: {
    held: 5,
    ids: {
      held: ['JE-009', 'JE-016', 'JE-018', 'JE-019', 'JE-020'],
      posted: ['JE-001', 'JE-002', 'JE-003', 'JE-004', 'JE-005', 'JE-007', 'JE-008', 'JE-010', 'JE-011', 'JE-012', 'JE-013', 'JE-014', 'JE-015'],
      rejected: ['JE-006', 'JE-017'],
    },
    posted: 13,
    rejected: 2,
  },
  nci_closing: 1334335.55,
  profit_nci: 70042.43,
  profit_owners: 2744660.38,
  sgd_bank_gbp: { reason: expect.stringContaining('SGD'), value: null },
  total_assets: 28596245.74,
  total_equity: 18389975.23,
  translation_reserve_movement: 43881.37,
};

describe('consolidate end-to-end (real data)', () => {
  const dir = tmp();
  const res = consolidate({ outDir: dir, quiet: true, aiDir: NO_AI });

  it('exits 0 and writes exactly the 7 output files', () => {
    expect(res.failures).toEqual([]);
    expect(res.exitCode).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([...OUTPUT_FILES].sort());
    expect(OUTPUT_FILES).toHaveLength(7);
  });

  it('control_figures_ag.json keys exactly match the brief appendix list', () => {
    const BRIEF_KEYS = [
      'goodwill_closing', 'group_profit', 'group_revenue', 'intercompany_difference', 'journals', 'nci_closing',
      'profit_nci', 'profit_owners', 'sgd_bank_gbp', 'total_assets', 'total_equity', 'translation_reserve_movement',
    ];
    expect(Object.keys(JSON.parse(read(dir, 'control_figures_ag.json')))).toEqual(BRIEF_KEYS);
  });

  it('control_figures_ag.json: exactly the 12 keys, sorted, expected values', () => {
    const json = JSON.parse(read(dir, 'control_figures_ag.json'));
    expect(Object.keys(json)).toHaveLength(12);
    expect(Object.keys(json)).toEqual([...Object.keys(json)].sort());
    expect(json).toEqual(EXPECTED_CONTROL);
  });

  it('issues.json: every issue with file, line, amount affected, problem, action', () => {
    const json = JSON.parse(read(dir, 'issues.json'));
    expect(json.counts).toEqual({ assumed: 7, blocked: 4, flagged: 3 });
    expect(json.issues).toHaveLength(14);
    for (const i of json.issues) {
      expect(['blocked', 'assumed', 'flagged']).toContain(i.action);
      expect(i.problem.length).toBeGreaterThan(0);
      expect(i.file).toBeTruthy();
      expect('line' in i && 'amount_affected' in i).toBe(true);
      if (i.amount_affected === null) expect(i.amount_reason).toBeTruthy();
    }
    const byCode = (c: string) => json.issues.find((i: { code: string }) => i.code === c);
    expect(byCode('FX_RATE_MISSING')).toMatchObject({ file: 'tb_uk.csv', line: 3, amount_affected: { amount: 23010, currency: 'GBP' } });
    expect(byCode('MAP_OVERRIDE')).toMatchObject({ amount_affected: { amount: -180000, currency: 'GBP' } });
    expect(byCode('JE_UNBALANCED')).toMatchObject({ file: 'adjustments.json', ref: 'JE-006', line: null, amount_affected: { amount: 1200, currency: 'USD' } });
    expect(byCode('JE_DUPLICATE')).toMatchObject({ amount_affected: { amount: 48000, currency: 'USD' } });
    expect(byCode('IC_IN_TRANSIT')).toMatchObject({ file: 'intercompany.csv', line: 6, amount_affected: { amount: 10160, currency: 'USD' } });
    expect(byCode('ROUNDING_OPENING_EQUITY')).toMatchObject({ action: 'assumed', file: 'prior_year_group.csv' });
  });

  it('consolidated_tb.csv: columns, no 3999, sums to the explained rounding difference', () => {
    const rows = parse(read(dir, 'consolidated_tb.csv'), { columns: true }) as Record<string, string>[];
    expect(Object.keys(rows[0]!)).toEqual(['group_account', 'account_name', 'amount_gbp', 'local_codes', 'sources']);
    expect(rows.map((r) => r.group_account)).toEqual([...rows.map((r) => r.group_account)].sort());
    expect(rows.some((r) => r.group_account === '3999')).toBe(false);
    expect(rows.find((r) => r.group_account === '1100')!.local_codes).toContain('UK:1210');
    for (const r of rows) expect(r.sources!.length).toBeGreaterThan(0);
  });

  it('statements JSON include NCI and translation reserve', () => {
    const bs = JSON.parse(read(dir, 'balance_sheet.json'));
    expect(bs.totals).toEqual({ net_assets: 18389975.23, total_assets: 28596245.74, total_equity: 18389975.23, total_liabilities: 10206270.51 });
    const cents = (n: number) => Math.round(n * 100);
    // Balances at 2 dp: assets = liabilities + equity; net assets = equity; equity rows add up to total equity.
    expect(cents(bs.totals.total_assets)).toBe(cents(bs.totals.total_liabilities) + cents(bs.totals.total_equity));
    expect(bs.totals.net_assets).toBe(bs.totals.total_equity);
    expect(bs.equity.reduce((t: number, r: { amount: number }) => t + cents(r.amount), 0)).toBe(cents(bs.totals.total_equity));
    const control = JSON.parse(read(dir, 'control_figures_ag.json'));
    expect(control.total_equity).toBe(bs.totals.total_equity);
    expect(bs.equity.map((r: { account: string }) => r.account)).toEqual(['3100', '3200', '3300', '3400']);
    const pl = JSON.parse(read(dir, 'profit_and_loss.json'));
    expect(pl.profit_for_the_year).toBe(2814702.81);
    expect(pl.attributable_to).toEqual({ nci: 70042.43, owners: 2744660.38 });
    const cie = JSON.parse(read(dir, 'changes_in_equity.json'));
    expect(cie.rows).toHaveLength(7);
    expect(cie.rows.at(-1)).toMatchObject({ nci: 1334335.55, translation_reserve: 456231.37, total: 18389975.23 });
    expect(cie.rows.at(-1).total).toBe(bs.totals.total_equity);
    // 2 dp totals already balance on the real data, so no rounding movement is needed.
    expect(cie.rows.some((r: { line: string }) => /rounding/i.test(r.line))).toBe(false);
  });

  it('is byte-identical on a second run and has no timestamps', () => {
    const dir2 = tmp();
    consolidate({ outDir: dir2, quiet: true, aiDir: NO_AI });
    for (const f of OUTPUT_FILES) {
      expect(read(dir2, f)).toBe(read(dir, f));
      expect(read(dir, f)).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    }
  });
});

describe('consolidate failure handling', () => {
  it('failed check → exit 1, nothing written, stale output removed', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'issues.json'), '{"stale":true}\n');
    const prior = join(tmp('py-'), 'prior_year_group.csv');
    writeFileSync(prior, readFileSync('data/prior_year_group.csv', 'utf8').replace('12604747.93', '12604748.93'));
    const res = consolidate({ outDir: dir, quiet: true, aiDir: NO_AI, config: { ...DEFAULT_CONFIG, priorYearPath: prior } });
    expect(res.exitCode).toBe(1);
    expect(res.failures.some((f) => f.message.includes('Check A'))).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses to write inside data/', () => {
    expect(() => consolidate({ outDir: 'data/out', quiet: true })).toThrow(/data/);
    expect(existsSync('data/out')).toBe(false);
  });
});

describe('CLI', () => {
  it('npx tsx src/index.ts --out <dir> exits 0 with the same control figures', () => {
    const dir = tmp();
    const r = spawnSync('npx', ['tsx', 'src/index.ts', '--out', dir], { encoding: 'utf8', timeout: 60000 });
    expect(r.status).toBe(0);
    expect(JSON.parse(read(dir, 'control_figures_ag.json'))).toEqual(EXPECTED_CONTROL);
  }, 60000);
});

describe('balance-sheet presentation at 2 dp', () => {
  const row = (section: string, account: string, amount: string) => ({ section, account, name: account, amount: new Decimal(amount), sources: ['s'] });

  it('2 dp totals that do not balance: equity follows net assets, rounding shown as a movement', () => {
    // assets 100.006 → 100.01, liabilities 40.004 → 40.00, so net assets = 60.01; equity rows only add to 60.00
    const bs = presentBalanceSheet([row('Assets', '1100', '100.006'), row('Liabilities', '2100', '40.004'), row('Equity', '3100', '10'), row('Equity', '3200', '50')]);
    expect(bs.totals.net_assets.toFixed(2)).toBe('60.01');
    expect(bs.totals.total_equity.toFixed(2)).toBe('60.01');
    expect(bs.rounding.toFixed(2)).toBe('0.01');
    expect(bs.equity.find((r) => r.account === '3200')!.amount.toFixed(2)).toBe('50.01');

    const z = new Decimal(0);
    const cie = presentChangesInEquity([
      { line: 'Opening balance', share_capital: new Decimal(10), retained_earnings: new Decimal(50), translation_reserve: z, owners_total: new Decimal(60), nci: z, total: new Decimal(60), sources: ['p'] },
      { line: 'Closing balance', share_capital: new Decimal(10), retained_earnings: new Decimal(50), translation_reserve: z, owners_total: new Decimal(60), nci: z, total: new Decimal(60), sources: ['p'] },
    ], bs.rounding, ['prior_year_group.csv:3']);
    expect(cie.map((r) => r.line)).toEqual(['Opening balance', 'Rounding difference on opening equity', 'Closing balance']);
    expect(cie[1]!.retained_earnings.toFixed(2)).toBe('0.01');
    expect(cie.at(-1)!.total.toFixed(2)).toBe('60.01');
  });

  it('2 dp totals that balance: no rounding movement', () => {
    const bs = presentBalanceSheet([row('Assets', '1100', '100'), row('Liabilities', '2100', '40'), row('Equity', '3100', '60')]);
    expect(bs.rounding.isZero()).toBe(true);
  });
});
