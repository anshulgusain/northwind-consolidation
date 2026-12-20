import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseInPlMonthly, profitForMonths } from '../src/parsers/inPlMonthly.js';
import { buildIndiaLines } from '../src/india.js';
import type { Line } from '../src/types.js';

const TB = 'data/tb_in.csv';
const PL = 'data/in_pl_monthly.csv';
const ctx = () => ({ entity: 'IN', currency: 'INR', issues: new IssuesLog() });

const sum = (lines: Line[]) => lines.reduce((t, l) => t.plus(l.amount!), new Decimal(0));

describe('parseInPlMonthly', () => {
  it('parses all 72 monthly rows with month and file:line source', () => {
    const c = ctx();
    const rows = parseInPlMonthly(PL, c);
    expect(rows).toHaveLength(72);
    expect(rows[0]).toMatchObject({ month: '2024-04', code: 'IN-REV', sources: ['in_pl_monthly.csv:2'] });
    expect(rows[0]!.amount!.equals(-65600000)).toBe(true);
    expect(c.issues.all()).toHaveLength(0);
  });

  it('Apr–Jun profit = 18,000,000 INR (matches acquisition_note.md)', () => {
    const rows = parseInPlMonthly(PL, ctx());
    expect(profitForMonths(rows, '2024-04', '2024-06').equals(18000000)).toBe(true);
  });

  it('Jul–Dec profit = 42,000,000 INR', () => {
    const rows = parseInPlMonthly(PL, ctx());
    expect(profitForMonths(rows, '2024-07', '2024-12').equals(42000000)).toBe(true);
  });

  it('bad month → null + blocked', () => {
    const c = ctx();
    const path = join(mkdtempSync(join(tmpdir(), 'pl-')), 'in_pl_monthly.csv');
    writeFileSync(path, 'ledger_code,ledger_name,month,amount,dr_cr\nIN-REV,Revenue,Jul-24,100.00,Cr\n');
    const [r] = parseInPlMonthly(path, c);
    expect(r!.amount).toBeNull();
    expect(c.issues.all()[0]).toMatchObject({ action: 'blocked', code: 'PL_BAD_MONTH' });
  });
});

describe('buildIndiaLines', () => {
  const c = ctx();
  const lines = buildIndiaLines({ tbPath: TB, plPath: PL, acquisitionDate: '2024-07-01', periodEnd: '2024-12-31', ctx: c });
  const byCode = (code: string) => lines.filter((l) => l.code === code);

  it('sums to exactly 0', () => {
    expect(lines.every((l) => l.amount !== null)).toBe(true);
    expect(sum(lines).isZero()).toBe(true);
  });

  it('P&L lines are Jul–Dec only, each sourced from its 6 monthly rows', () => {
    const rev = byCode('IN-REV');
    expect(rev).toHaveLength(1);
    expect(rev[0]!.amount!.equals(-(65550000 + 69920000 + 74290000 * 3 + 78660000))).toBe(true);
    expect(rev[0]!.sources).toEqual([5, 6, 7, 8, 9, 10].map((n) => `in_pl_monthly.csv:${n}`));
    expect(lines.some((l) => l.sources.includes('tb_in.csv:14'))).toBe(false); // tb_in IN-REV YTD row not used
  });

  it('Jul–Dec P&L nets to 42,000,000 profit', () => {
    const plCodes = ['IN-REV', 'IN-COGS', 'IN-EMP', 'IN-RENT', 'IN-DEP', 'IN-OTH', 'IN-FIN', 'IN-TXE'];
    expect(sum(lines.filter((l) => plCodes.includes(l.code))).neg().equals(42000000)).toBe(true);
  });

  it('balance sheet comes from tb_in', () => {
    expect(byCode('IN-BNK-01')[0]!.sources).toEqual(['tb_in.csv:2']);
    expect(byCode('IN-ACD')[0]!.amount!.equals(-141000000)).toBe(true);
  });

  it('adds Apr–Jun pre-acquisition profit to reserves, logged as assumed', () => {
    const re = byCode('IN-RE');
    expect(re).toHaveLength(2);
    const preAcq = re.find((l) => l.sources[0]!.startsWith('in_pl_monthly.csv'))!;
    expect(preAcq.amount!.equals(-18000000)).toBe(true);
    expect(preAcq.sources).toHaveLength(24); // 8 codes × 3 months
    const assumed = c.issues.byAction('assumed');
    expect(assumed).toHaveLength(1);
    expect(assumed[0]!.code).toBe('IN_PRE_ACQ_PROFIT_TO_RESERVES');
  });

  it('equity at completion = 678,000,000 INR (share capital + reserves incl. Apr–Jun)', () => {
    const equity = sum([...byCode('IN-SC'), ...byCode('IN-RE')]);
    expect(equity.equals(-678000000)).toBe(true);
  });

  it('monthly reconciles to tb_in YTD: no blocked/flagged issues', () => {
    expect(c.issues.byAction('blocked')).toHaveLength(0);
    expect(c.issues.byAction('flagged')).toHaveLength(0);
  });
});

describe('buildIndiaLines guards', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'in-'));

  it('monthly not reconciling to tb_in YTD → blocked', () => {
    const d = dir();
    const tb = join(d, 'tb_in.csv');
    const pl = join(d, 'in_pl_monthly.csv');
    writeFileSync(tb, 'ledger_code,ledger_name,period,amount,dr_cr\nIN-BNK-01,Bank,FY25 YTD,100.00,Dr\nIN-REV,Revenue,FY25 YTD,100.00,Cr\n');
    writeFileSync(pl, 'ledger_code,ledger_name,month,amount,dr_cr\nIN-REV,Revenue,2024-04,40.00,Cr\nIN-REV,Revenue,2024-07,50.00,Cr\n');
    const c = ctx();
    buildIndiaLines({ tbPath: tb, plPath: pl, acquisitionDate: '2024-07-01', periodEnd: '2024-12-31', ctx: c });
    expect(c.issues.byAction('blocked').map((i) => i.code)).toContain('IN_PL_RECONCILIATION');
  });

  it('acquisition not on the 1st of a month → blocked (cannot split a month)', () => {
    const c = ctx();
    buildIndiaLines({ tbPath: TB, plPath: PL, acquisitionDate: '2024-07-15', periodEnd: '2024-12-31', ctx: c });
    expect(c.issues.byAction('blocked').map((i) => i.code)).toContain('IN_MID_MONTH_ACQUISITION');
  });
});
