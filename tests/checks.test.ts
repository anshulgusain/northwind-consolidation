import { describe, it, expect } from 'vitest';
import { Decimal } from 'decimal.js';
import { runPipeline, type PipelineResult } from '../src/pipeline.js';
import { runChecks } from '../src/checks.js';
import type { Line } from '../src/types.js';

const R = runPipeline();
const checksOf = (r: PipelineResult) => [...new Set(runChecks(r).map((f) => f.check))].sort((a, b) => a - b);
const extra = (entity: string, code: string, amount: string): Line => ({ entity, code, currency: 'GBP', amount: new Decimal(amount), sources: ['test'] });

describe('runChecks', () => {
  it('all 7 checks pass on the real data', () => {
    expect(runChecks(R)).toEqual([]);
  });

  it('1: entity TB not summing to 0', () => {
    const r = { ...R, adjusted: { ...R.adjusted, lines: [...R.adjusted.lines, extra('US', '1100', '1')] } };
    expect(checksOf(r)).toEqual([1]);
  });

  it('2: consolidated TB difference over 0.01', () => {
    const [first, ...rest] = R.consolidatedTb;
    const r = { ...R, consolidatedTb: [{ ...first!, amount: first!.amount!.plus('0.02') }, ...rest] };
    expect(checksOf(r)).toContain(2);
  });

  it('3: assets ≠ liabilities + equity', () => {
    const st = R.statements!;
    const i = st.balanceSheet.findIndex((x) => x.section === 'Assets');
    const bs = st.balanceSheet.map((x, j) => (j === i ? { ...x, amount: x.amount.plus(1) } : x));
    expect(checksOf({ ...R, statements: { ...st, balanceSheet: bs } })).toContain(3);
  });

  it('4: balance-sheet equity row ≠ rollforward closing', () => {
    const st = R.statements!;
    const bs = st.balanceSheet.map((x) => (x.section === 'Equity' && x.account === '3200' ? { ...x, amount: x.amount.plus(1) } : x));
    expect(checksOf({ ...R, statements: { ...st, balanceSheet: bs } })).toContain(4);
  });

  it('5: eliminated account left with a balance, or 3999 in the final TB', () => {
    const r1 = { ...R, eliminations: { ...R.eliminations, lines: [...R.eliminations.lines, extra('US', '1250', '5')] } };
    expect(checksOf(r1)).toContain(5);
    const st = R.statements!;
    const r2 = { ...R, statements: { ...st, finalTb: [...st.finalTb, extra('GROUP', '3999', '1')] } };
    expect(checksOf(r2)).toContain(5);
  });

  it('6: rollforward NCI ≠ nci_closing_gbp', () => {
    const f = R.acquisition.nci_closing_gbp!;
    const r = { ...R, acquisition: { ...R.acquisition, nci_closing_gbp: { ...f, value: f.value!.plus('0.01') } } };
    expect(checksOf(r)).toEqual([6]);
  });

  it('7: a reported figure without sources', () => {
    const st = R.statements!;
    const bs = st.balanceSheet.map((x, j) => (j === 0 ? { ...x, sources: [] } : x));
    expect(checksOf({ ...R, statements: { ...st, balanceSheet: bs } })).toEqual([7]);
    const cf = { ...R.controlFigures, group_profit: { value: R.controlFigures.group_profit!.value, sources: [] } };
    expect(checksOf({ ...R, controlFigures: cf })).toEqual([7]);
  });

  it('collects every failure (two faults → two failures)', () => {
    const f = R.acquisition.nci_closing_gbp!;
    const r = {
      ...R,
      adjusted: { ...R.adjusted, lines: [...R.adjusted.lines, extra('UK', '1100', '1')] },
      acquisition: { ...R.acquisition, nci_closing_gbp: { ...f, value: f.value!.plus(1) } },
    };
    expect(checksOf(r)).toEqual([1, 6]);
  });

  it('statements that failed to build are reported, alongside other failures', () => {
    const r = { ...R, statements: null, statementsError: 'Check A failed: test' };
    const failures = runChecks(r);
    expect(failures.some((x) => x.check === 4 && x.message.includes('Check A failed'))).toBe(true);
    expect(failures.map((x) => x.check)).toEqual(expect.arrayContaining([3, 4, 6]));
  });
});
