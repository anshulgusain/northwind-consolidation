import { describe, it, expect } from 'vitest';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines, aggregate } from '../src/mapping.js';
import { postJournals } from '../src/journals.js';
import { applyEntityAdjustments } from '../src/entityAdjustments.js';
import { getRate, translateLines } from '../src/fx.js';
import type { Line } from '../src/types.js';

// End-to-end on the real data: parse → map → journals → entity adjustments → aggregate → translate.
// Values are kept at full precision and rounded to 2 dp only in the assertions.

const END = '2024-12-31';
const CURRENCIES = { US: 'USD', UK: 'GBP', IN: 'INR' };
const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};

describe('pipeline to translation (real data)', () => {
  const issues = new IssuesLog();

  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: END,
      ctx: { entity: 'IN', currency: 'INR', issues },
    }),
  ];
  const tb = mapLines(raw, { ...MAPPING, issues });
  const journals = postJournals({
    path: 'data/adjustments.json', overridesPath: 'config/overrides.json', mapping: MAPPING,
    currencies: CURRENCIES, tbLines: tb, periodStart: '2024-01-01', periodEnd: END, issues,
  });
  const adjusted = applyEntityAdjustments({
    lines: [...tb, ...journals.lines], entities: ['UK'], currencies: CURRENCIES,
    intercompanyPath: 'data/intercompany.csv', fxPath: 'data/fx_rates.csv', coaPath: 'data/group_coa.csv',
    periodEnd: END, inTransitAccounts: { UK: { debit: '6300', credit: '2150' } }, fxDifferenceAccount: '7300', issues,
  });
  const agg = aggregate(adjusted.lines);
  const translated = Object.fromEntries(
    ['US', 'UK', 'IN'].map((e) => [e, translateLines(agg.filter((l) => l.entity === e), e, { issues, periodEnd: END }).translated]),
  ) as Record<string, Line[]>;

  const f2 = (d: Decimal | null | undefined) => d?.toFixed(2) ?? null;
  const profit = (e: string) =>
    translated[e]!.filter((l) => /^[4-8]/.test(l.code)).reduce((t, l) => t.plus(l.amount!), new Decimal(0)).neg();
  const cash = (e: string) => translated[e]!.find((l) => l.code === '1100')?.amount;

  it('GBP/INR cross rates via USD', () => {
    const rateIssues = new IssuesLog();
    const rate = (type: string, asOf?: string) => getRate('GBP', 'INR', type, { issues: rateIssues, ...(asOf ? { asOf } : {}) })!.rate;
    expect(rate('closing', END).toString()).toBe('107.28186');
    expect(rate('h2_average').toString()).toBe('107.7918');
    expect(rate('spot', '2024-07-01').toString()).toBe('105.446655');
    expect(rateIssues.all()).toHaveLength(0);
  });

  it('translated profit per entity (P&L, credit positive)', () => {
    expect(f2(profit('US'))).toBe('1452464.79');
    expect(f2(profit('UK'))).toBe('1012025.86');
    expect(f2(profit('IN'))).toBe('350212.17');
  });

  it('translated 1100 Cash per entity', () => {
    expect(f2(cash('US'))).toBe('3890662.41');
    expect(f2(cash('UK'))).toBe('1263010.00');
    expect(f2(cash('IN'))).toBe('2656553.49');
  });

  it('journals summary: 13 posted / 2 rejected / 5 held', () => {
    expect(journals.summary.posted).toHaveLength(13);
    expect(journals.summary.rejected).toEqual(['JE-006', 'JE-017']);
    expect(journals.summary.held).toEqual(['JE-009', 'JE-016', 'JE-018', 'JE-019', 'JE-020']);
  });

  it('issue counts by action and the list of issue codes', () => {
    expect(issues.counts()).toEqual({ blocked: 4, assumed: 6, flagged: 3 });
    expect(issues.all().map((i) => i.code)).toEqual([
      'IN_PRE_ACQ_PROFIT_TO_RESERVES',
      'MAP_OVERRIDE',
      'JE_SUSPICIOUS_TEXT',
      'JE_UNBALANCED',
      'JE_FLIPS_BALANCE',
      'JE_UNMAPPED_ACCOUNT',
      'JE_OUT_OF_PERIOD',
      'JE_HELD_BY_DECISION',
      'JE_DUPLICATE',
      'JE_HELD_BY_DECISION',
      'IC_IN_TRANSIT',
      'FX_RATE_MISSING',
      'FX_DIFF_EXCLUDED',
    ]);
  });
});
