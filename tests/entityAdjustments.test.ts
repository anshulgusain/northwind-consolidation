import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines } from '../src/mapping.js';
import { postJournals } from '../src/journals.js';
import { applyEntityAdjustments } from '../src/entityAdjustments.js';
import type { Line } from '../src/types.js';

const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};
const CURRENCIES = { US: 'USD', UK: 'GBP', IN: 'INR' };

function realInput(): Line[] {
  const s = new IssuesLog();
  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: s }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: s }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: '2024-12-31',
      ctx: { entity: 'IN', currency: 'INR', issues: s },
    }),
  ];
  const tb = mapLines(raw, { ...MAPPING, issues: s });
  const { lines } = postJournals({
    path: 'data/adjustments.json', overridesPath: 'config/overrides.json', mapping: MAPPING,
    currencies: CURRENCIES, tbLines: tb, periodStart: '2024-01-01', periodEnd: '2024-12-31', issues: s,
  });
  return [...tb, ...lines];
}

const BASE = {
  entities: ['UK'],
  currencies: CURRENCIES,
  periodEnd: '2024-12-31',
  inTransitAccounts: { UK: { debit: '6300', credit: '2150' } },
  fxDifferenceAccount: '7300',
};

const total = (lines: Line[], entity: string, code?: string) =>
  lines.filter((l) => l.entity === entity && (code === undefined || l.code === code)).reduce((t, l) => t.plus(l.amount!), new Decimal(0));

describe('applyEntityAdjustments on real data', () => {
  const input = realInput();
  const issues = new IssuesLog();
  const res = applyEntityAdjustments({
    ...BASE, lines: input, intercompanyPath: 'data/intercompany.csv', fxPath: 'data/fx_rates.csv', coaPath: 'data/group_coa.csv',
    figureNames: { 'UK:1210': 'sgd_bank_gbp', 'UK:2150': 'uk_ic_payable_gbp' }, issues,
  });
  const adj = res.adjustments;
  const codes = issues.all().map((i) => [i.code, i.action]);

  it('finds exactly one in-transit invoice (INV-US-2291) and posts Dr 6300 / Cr 2150 at closing', () => {
    const it = issues.all().filter((i) => i.code === 'IC_IN_TRANSIT');
    expect(it).toHaveLength(1);
    expect(it[0]!.details!.docRef).toBe('INV-US-2291');
    const inTransit = adj.filter((l) => l.sources[0] === 'intercompany.csv:6');
    expect(inTransit).toHaveLength(2);
    const dr = inTransit.find((l) => l.code === '6300')!;
    const cr = inTransit.find((l) => l.code === '2150')!;
    expect(dr.amount!.toFixed(10)).toBe('8108.5395051875');
    expect(cr.amount!.toFixed(10)).toBe('-8108.5395051875');
    expect(cr.txnCurrency).toBe('USD');
    expect(cr.txnAmount!.equals(-10160)).toBe(true);
    expect(dr.sources).toEqual(['intercompany.csv:6', 'fx_rates.csv:6']);
  });

  it('retranslates UK 2150 (USD -640,000) at closing; difference to 7300', () => {
    const r = res.retranslations.find((x) => x.entity === 'UK' && x.localCode === '2150')!;
    expect(r.txnAmount.equals(-640000)).toBe(true);
    expect(r.difference!.toFixed(10)).toBe('-11957.8825538707');
    const fx = adj.filter((l) => l.code === '7300');
    expect(fx).toHaveLength(1);
    expect(fx[0]!.amount!.toFixed(10)).toBe('11957.8825538707');
    expect(fx[0]!.sources).toEqual(expect.arrayContaining(['tb_uk.csv:10', 'intercompany.csv:6', 'fx_rates.csv:6']));
  });

  it('UK 2150 ends at closing value; figure exposed', () => {
    const all = res.lines;
    expect(total(all, 'UK', '2150').toFixed(10)).toBe('-510774.1420590583');
    expect(res.figures.uk_ic_payable_gbp!.toFixed(10)).toBe('-510774.1420590583');
  });

  it('UK 1210 SGD: no closing rate → booked value kept, sgd_bank_gbp null, blocked + assumed issues', () => {
    expect(res.figures.sgd_bank_gbp).toBeNull();
    const r = res.retranslations.find((x) => x.localCode === '1210')!;
    expect(r.closingGbp).toBeNull();
    expect(r.nullReason).toBeTruthy();
    expect(r.bookedGbp.equals('23010')).toBe(true);
    expect(codes).toEqual(expect.arrayContaining([['FX_RATE_MISSING', 'blocked'], ['FX_DIFF_EXCLUDED', 'assumed']]));
    expect(adj.some((l) => l.sources.includes('tb_uk.csv:3'))).toBe(false);
    const missing = issues.all().find((i) => i.code === 'FX_RATE_MISSING')!;
    expect(missing.details!.availableTypes).toEqual(['opening', 'average']);
  });

  it('never uses opening, average, h2_average or spot rates', () => {
    const banned = ['fx_rates.csv:2', 'fx_rates.csv:3', 'fx_rates.csv:4', 'fx_rates.csv:5', 'fx_rates.csv:12', 'fx_rates.csv:13'];
    for (const l of res.lines) for (const b of banned) expect(l.sources).not.toContain(b);
  });

  it('every adjustment has ≥ 2 sources; every entity still sums to exactly 0', () => {
    expect(adj).toHaveLength(4);
    for (const l of adj) expect(l.sources.length).toBeGreaterThanOrEqual(2);
    for (const e of ['US', 'UK', 'IN']) expect(total(res.lines, e).isZero()).toBe(true);
  });

  it('no unexpected issues', () => {
    expect(codes.map((c) => c[0]).sort()).toEqual(['FX_DIFF_EXCLUDED', 'FX_RATE_MISSING', 'IC_IN_TRANSIT']);
  });
});

// ---------- fixtures ----------

const COA = 'account_code,account_name,account_type,statement,cash_flow_category,normal_balance\n' +
  '1100,Cash,Asset,BS,Cash,Debit\n2150,IC payables,Liability,BS,Operating,Credit\n' +
  '6300,IC fees,Expense,PL,Operating,Debit\n7300,FX,Expense,PL,NonCash,Debit\n';
const FX = 'base_currency,quote_currency,rate_type,rate,as_of,convention\nGBP,USD,closing,1.25,2024-12-31,USD per 1 GBP\n';
const IC_HEAD = 'reporting_entity,counterparty,doc_ref,doc_date,doc_currency,doc_amount,booked_currency,booked_amount,description\n';

function fixture(opts: { ic: string; fx?: string; lines?: Line[] }) {
  const d = mkdtempSync(join(tmpdir(), 'ea-'));
  const p = (n: string, c: string) => { const f = join(d, n); writeFileSync(f, c); return f; };
  const lines: Line[] = opts.lines ?? [
    { entity: 'UK', code: '2150', localCode: '2150', currency: 'GBP', amount: new Decimal(-80), txnCurrency: 'USD', txnAmount: new Decimal(-100), sources: ['tb_uk.csv:10'] },
    { entity: 'UK', code: '6300', localCode: '8210', currency: 'GBP', amount: new Decimal(80), sources: ['tb_uk.csv:22'] },
  ];
  const issues = new IssuesLog();
  const res = applyEntityAdjustments({
    ...BASE, currencies: { US: 'USD', UK: 'GBP' }, lines,
    intercompanyPath: p('intercompany.csv', IC_HEAD + opts.ic), fxPath: p('fx_rates.csv', opts.fx ?? FX), coaPath: p('group_coa.csv', COA), issues,
  });
  return { ...res, issues, codes: issues.all().map((i) => i.code) };
}

describe('applyEntityAdjustments guards', () => {
  it('finds every one-sided doc_ref (nothing hard-coded)', () => {
    const r = fixture({ ic: 'US,UK,A-1,2024-12-30,USD,50.00,USD,50.00,Fee\nUS,UK,B-2,2024-12-31,USD,25.00,USD,25.00,Fee\n' });
    expect(r.issues.all().filter((i) => i.code === 'IC_IN_TRANSIT').map((i) => i.details!.docRef)).toEqual(['A-1', 'B-2']);
    // payable USD -175 at 1.25 = -140; booked -80 - 40 - 20 = -140 → no FX difference
    expect(r.adjustments.filter((l) => l.code === '7300')).toHaveLength(0);
    expect(total(r.lines, 'UK', '2150').equals(-140)).toBe(true);
  });

  it('both sides recorded with different doc amounts → IC_DOC_MISMATCH', () => {
    const r = fixture({ ic: 'US,UK,A-1,2024-12-30,USD,50.00,USD,50.00,Fee\nUK,US,A-1,2024-12-30,USD,55.00,GBP,44.00,Fee\n' });
    expect(r.codes).toContain('IC_DOC_MISMATCH');
    expect(r.codes).not.toContain('IC_IN_TRANSIT');
  });

  it('no closing rate → in-transit not posted, FX_RATE_MISSING', () => {
    const r = fixture({
      ic: 'US,UK,A-1,2024-12-30,USD,50.00,USD,50.00,Fee\n',
      fx: 'base_currency,quote_currency,rate_type,rate,as_of,convention\nGBP,USD,average,1.27,FY2024,USD per 1 GBP\n',
    });
    expect(r.adjustments.filter((l) => l.code === '6300')).toHaveLength(0);
    expect(r.codes.filter((c) => c === 'FX_RATE_MISSING').length).toBeGreaterThanOrEqual(1);
    expect(r.codes).not.toContain('IC_IN_TRANSIT');
  });

  it('receiver with no in-transit accounts configured → IC_IN_TRANSIT_UNHANDLED', () => {
    const r = fixture({ ic: 'UK,US,X-1,2024-12-31,GBP,10.00,GBP,10.00,Recharge\n' });
    expect(r.codes).toContain('IC_IN_TRANSIT_UNHANDLED');
  });

  it('foreign-currency line on a P&L account → FX_NOT_RETRANSLATED', () => {
    const r = fixture({
      ic: '',
      lines: [
        { entity: 'UK', code: '6300', localCode: '8210', currency: 'GBP', amount: new Decimal(80), txnCurrency: 'USD', txnAmount: new Decimal(100), sources: ['tb_uk.csv:22'] },
        { entity: 'UK', code: '1100', localCode: '1200', currency: 'GBP', amount: new Decimal(-80), sources: ['tb_uk.csv:2'] },
      ],
    });
    expect(r.codes).toEqual(['FX_NOT_RETRANSLATED']);
    expect(r.adjustments).toHaveLength(0);
  });
});
