import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk, parseTbIn } from '../src/parsers/index.js';
import type { Line } from '../src/types.js';

const sum = (lines: Line[]) =>
  lines.reduce((t, l) => {
    if (l.amount === null) throw new Error(`null amount at ${l.sources.join(',')}`);
    return t.plus(l.amount);
  }, new Decimal(0));

const find = (lines: Line[], code: string) => lines.filter((l) => l.code === code);

const tmpCsv = (name: string, content: string) => {
  const path = join(mkdtempSync(join(tmpdir(), 'tb-')), name);
  writeFileSync(path, content);
  return path;
};

describe('real trial balances', () => {
  const cases = [
    { name: 'US', file: 'data/tb_us.csv', parse: parseTbUs, currency: 'USD', rows: 25 },
    { name: 'UK', file: 'data/tb_uk.csv', parse: parseTbUk, currency: 'GBP', rows: 23 },
    { name: 'IN', file: 'data/tb_in.csv', parse: parseTbIn, currency: 'INR', rows: 20 },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      const issues = new IssuesLog();
      const lines = c.parse(c.file, { entity: c.name, currency: c.currency, issues });

      it('sums to exactly 0', () => {
        expect(sum(lines).isZero()).toBe(true);
      });

      it('has the expected row count, no nulls, no issues', () => {
        expect(lines).toHaveLength(c.rows);
        expect(lines.every((l) => l.amount !== null)).toBe(true);
        expect(issues.all()).toHaveLength(0);
      });

      it('every line has exactly one file:line source and the right entity/currency', () => {
        for (const l of lines) {
          expect(l.sources).toHaveLength(1);
          expect(l.sources[0]).toMatch(/^tb_(us|uk|in)\.csv:\d+$/);
          expect(l.entity).toBe(c.name);
          expect(l.currency).toBe(c.currency);
          expect(typeof l.code).toBe('string');
        }
      });
    });
  }

  it('UK spot checks', () => {
    const lines = parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: new IssuesLog() });
    const pm = find(lines, '0030')[0]!;
    expect(pm.code).toBe('0030');
    expect(pm.sources).toEqual(['tb_uk.csv:7']);
        const dep = find(lines, '0031');
    expect(dep).toHaveLength(1);
    expect(dep[0]!.sources).toEqual(['tb_uk.csv:8']);
    expect(dep[0]!.amount!.equals(-1060000)).toBe(true);
    expect(lines.some((l) => l.code === '30' || l.code === '31')).toBe(false);
    const due = find(lines, '2150')[0]!;
    expect(due.txnCurrency).toBe('USD');
    expect(due.txnAmount!.equals('-629840.00')).toBe(true);
    expect(due.amount!.equals('-490707.72')).toBe(true);
    const wages = find(lines, '7000');
    expect(wages.map((l) => l.costCentre).sort()).toEqual(['CC-OPS', 'CC-SALES']);
    expect(wages.map((l) => l.sources[0])).toEqual(['tb_uk.csv:18', 'tb_uk.csv:19']);
  });

  it('US spot checks', () => {
    const lines = parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: new IssuesLog() });
    expect(find(lines, '1510')[0]!.amount!.equals(-2150000)).toBe(true);
    expect(find(lines, '1500')[0]!.name).toBe('Property, plant & equipment - cost');
  });

  it('IN spot checks', () => {
    const lines = parseTbIn('data/tb_in.csv', { entity: 'IN', currency: 'INR', issues: new IssuesLog() });
    expect(find(lines, 'IN-ACD')[0]!.amount!.equals(-141000000)).toBe(true);
    expect(find(lines, 'IN-BNK-01')[0]!.amount!.equals(285000000)).toBe(true);
  });
});

describe('bad rows', () => {
  it('US: unparseable amount → null + reason + blocked', () => {
    const issues = new IssuesLog();
    const path = tmpCsv('tb_us.csv', 'account_code,account_name,debit,credit\n1100,Cash,"1,000.00",0.00\n');
    const [l] = parseTbUs(path, { entity: 'US', currency: 'USD', issues });
    expect(l!.amount).toBeNull();
    expect(l!.nullReason).toBeTruthy();
    expect(l!.sources).toEqual(['tb_us.csv:2']);
    expect(issues.byAction('blocked')).toHaveLength(1);
    expect(issues.all()[0]!.code).toBe('TB_BAD_AMOUNT');
  });

  it('US: both debit and credit non-zero → net + flagged', () => {
    const issues = new IssuesLog();
    const path = tmpCsv('tb_us.csv', 'account_code,account_name,debit,credit\n1100,Cash,100.00,40.00\n');
    const [l] = parseTbUs(path, { entity: 'US', currency: 'USD', issues });
    expect(l!.amount!.equals(60)).toBe(true);
    expect(issues.byAction('flagged')[0]!.code).toBe('TB_BOTH_SIDES');
  });

  it('US: quoted comma name parses', () => {
    const path = tmpCsv('tb_us.csv', 'account_code,account_name,debit,credit\n1500,"PPE, cost",5.00,0.00\n');
    const [l] = parseTbUs(path, { entity: 'US', currency: 'USD', issues: new IssuesLog() });
    expect(l!.name).toBe('PPE, cost');
    expect(l!.amount!.equals(5)).toBe(true);
  });

  it('UK: missing balance → null + blocked', () => {
    const issues = new IssuesLog();
    const path = tmpCsv('tb_uk.csv', 'nominal_code,description,cost_centre,txn_currency,txn_amount,balance\n0030,Plant,,GBP,,\n');
    const [l] = parseTbUk(path, { entity: 'UK', currency: 'GBP', issues });
    expect(l!.amount).toBeNull();
    expect(l!.code).toBe('0030');
    expect(issues.all()[0]!.code).toBe('TB_BAD_AMOUNT');
  });

  it('IN: bad Dr/Cr → null + blocked', () => {
    const issues = new IssuesLog();
    const path = tmpCsv('tb_in.csv', 'ledger_code,ledger_name,period,amount,dr_cr\nIN-AR,Debtors,FY25 YTD,100.00,Debit\n');
    const [l] = parseTbIn(path, { entity: 'IN', currency: 'INR', issues });
    expect(l!.amount).toBeNull();
    expect(issues.all()[0]!).toMatchObject({ action: 'blocked', code: 'TB_BAD_DRCR', sources: ['tb_in.csv:2'] });
  });

  it('missing account code → skipped + blocked', () => {
    const issues = new IssuesLog();
    const path = tmpCsv('tb_in.csv', 'ledger_code,ledger_name,period,amount,dr_cr\n,Mystery,FY25 YTD,100.00,Dr\n');
    const lines = parseTbIn(path, { entity: 'IN', currency: 'INR', issues });
    expect(lines).toHaveLength(0);
    expect(issues.all()[0]!.code).toBe('TB_MISSING_CODE');
  });
});
