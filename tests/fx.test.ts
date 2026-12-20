import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { loadFxRates, convert } from '../src/fx.js';

const rates = loadFxRates('data/fx_rates.csv');
const END = '2024-12-31';

describe('convert (real fx_rates.csv)', () => {
  it('USD → GBP at closing divides by "USD per 1 GBP"', () => {
    const r = convert(rates, new Decimal(10160), 'USD', 'GBP', 'closing', END)!;
    expect(r.value.toFixed(10)).toBe('8108.5395051875');
    expect(r.sources).toEqual(['fx_rates.csv:6']);
  });

  it('GBP → USD at closing multiplies', () => {
    const r = convert(rates, new Decimal(100), 'GBP', 'USD', 'closing', END)!;
    expect(r.value.equals('125.3')).toBe(true);
  });

  it('INR → GBP at closing uses the policy-2 cross rate via USD (same type)', () => {
    const r = convert(rates, new Decimal('85.62').times('1.2530'), 'INR', 'GBP', 'closing', END)!;
    expect(r.value.equals(1)).toBe(true);
    expect(r.sources.sort()).toEqual(['fx_rates.csv:11', 'fx_rates.csv:6']);
  });

  it('SGD → GBP closing is missing (opening/average exist but are never used)', () => {
    expect(convert(rates, new Decimal(40000), 'SGD', 'GBP', 'closing', END)).toBeNull();
    expect(convert(rates, new Decimal(40000), 'SGD', 'GBP', 'average')).not.toBeNull();
  });

  it('same currency → identity with no sources', () => {
    const r = convert(rates, new Decimal(5), 'GBP', 'GBP', 'closing', END)!;
    expect(r.value.equals(5)).toBe(true);
    expect(r.sources).toEqual([]);
  });
});

describe('convert guards', () => {
  it('closing rate with as_of ≠ period end is treated as missing', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'fx-')), 'fx_rates.csv');
    writeFileSync(p, 'base_currency,quote_currency,rate_type,rate,as_of,convention\nGBP,USD,closing,1.2530,2023-12-31,USD per 1 GBP\n');
    expect(convert(loadFxRates(p), new Decimal(1), 'USD', 'GBP', 'closing', END)).toBeNull();
  });
});

// ---------- getRate / translateLines ----------
import { IssuesLog } from '../src/issues.js';
import { getRate, translateLines } from '../src/fx.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines, aggregate } from '../src/mapping.js';
import type { Line } from '../src/types.js';

describe('getRate', () => {
  const opts = () => ({ issues: new IssuesLog() });

  it('direct GBP/USD closing', () => {
    const r = getRate('GBP', 'USD', 'closing', { ...opts(), asOf: END })!;
    expect(r.rate.equals('1.2530')).toBe(true);
    expect(r.sources).toEqual(['fx_rates.csv:6']);
  });

  it('GBP/INR closing derived via USD (same type), both sources', () => {
    const r = getRate('GBP', 'INR', 'closing', { ...opts(), asOf: END })!;
    expect(r.rate.equals('107.28186')).toBe(true);
    expect(r.sources).toEqual(['fx_rates.csv:6', 'fx_rates.csv:11']);
  });

  it('GBP/INR h2_average derived via USD', () => {
    const r = getRate('GBP', 'INR', 'h2_average', opts())!;
    expect(r.rate.equals('107.7918')).toBe(true);
    expect(r.sources).toEqual(['fx_rates.csv:4', 'fx_rates.csv:9']);
  });

  it('GBP/SGD average is direct', () => {
    const r = getRate('GBP', 'SGD', 'average', opts())!;
    expect(r.rate.equals('1.7120')).toBe(true);
    expect(r.sources).toEqual(['fx_rates.csv:13']);
  });

  it('GBP/SGD closing missing → null + FX_RATE_MISSING, no fallback', () => {
    const o = opts();
    expect(getRate('GBP', 'SGD', 'closing', { ...o, asOf: END })).toBeNull();
    expect(o.issues.all()).toHaveLength(1);
    expect(o.issues.all()[0]).toMatchObject({ code: 'FX_RATE_MISSING', action: 'blocked' });
    expect(o.issues.all()[0]!.details!.availableTypes).toEqual(['opening', 'average']);
  });

  it('reverse lookup: USD→GBP closing = 1 / 1.2530', () => {
    const r = getRate('USD', 'GBP', 'closing', { ...opts(), asOf: END })!;
    expect(r.rate.equals(new Decimal(1).div('1.2530'))).toBe(true);
  });

  it('same currency → 1, no sources', () => {
    const r = getRate('GBP', 'GBP', 'closing', opts())!;
    expect(r.rate.equals(1)).toBe(true);
    expect(r.sources).toEqual([]);
  });

  it('closing with wrong asOf → null', () => {
    expect(getRate('GBP', 'USD', 'closing', { ...opts(), asOf: '2024-06-30' })).toBeNull();
  });
});

describe('translateLines (real pipeline)', () => {
  const s = new IssuesLog();
  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: s }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: s }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: END,
      ctx: { entity: 'IN', currency: 'INR', issues: s },
    }),
  ];
  const agg = aggregate(mapLines(raw, {
    coaPath: 'data/group_coa.csv', overridesPath: 'config/overrides.json',
    maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' }, groupCodedEntities: ['US'], issues: s,
  }));
  const of = (e: string) => agg.filter((l) => l.entity === e);
  const issues = new IssuesLog();
  const ctx = { issues, periodEnd: END };
  const us = translateLines(of('US'), 'US', ctx);
  const ind = translateLines(of('IN'), 'IN', ctx);
  const uk = translateLines(of('UK'), 'UK', ctx);
  const find = (ls: Line[], code: string) => ls.find((l) => l.code === code)!;

  it('US BS at closing, P&L at FY average', () => {
    const cash = find(us.translated, '1100');
    expect(cash.amount!.toString()).toBe('3890662.4102154828412');
    expect(cash.currency).toBe('GBP');
    expect(cash.sources.at(-1)).toBe('fx_rates.csv:6');
    expect(cash.translation).toMatchObject({ fromCurrency: 'USD', rateType: 'closing' });
    expect(cash.translation!.fromAmount!.equals(4875000)).toBe(true);
    const rev = find(us.translated, '4100');
    expect(rev.amount!.toString()).toBe('-14397496.087636932707');
    expect(rev.sources.at(-1)).toBe('fx_rates.csv:3');
  });

  it('IN BS at derived closing, P&L at derived h2_average', () => {
    const cash = find(ind.translated, '1100');
    expect(cash.amount!.equals(new Decimal(285000000).div('107.28186'))).toBe(true);
    expect(cash.sources.slice(-2)).toEqual(['fx_rates.csv:6', 'fx_rates.csv:11']);
    const rev = find(ind.translated, '4100');
    expect(rev.translation!.rate.equals('107.7918')).toBe(true);
    expect(rev.sources.slice(-2)).toEqual(['fx_rates.csv:4', 'fx_rates.csv:9']);
  });

  it('equity (3xxx) is returned separately, untranslated', () => {
    for (const [r, cur] of [[us, 'USD'], [ind, 'INR']] as const) {
      expect(r.equity.map((l) => l.code).sort()).toEqual(['3100', '3200']);
      for (const l of r.equity) expect(l.currency).toBe(cur);
      expect(r.translated.some((l) => l.code.startsWith('3'))).toBe(false);
    }
    expect(us.translated.length + us.equity.length).toBe(of('US').length);
    expect(ind.translated.length + ind.equity.length).toBe(of('IN').length);
  });

  it('UK (GBP) lines are returned unchanged', () => {
    expect(uk.translated.length + uk.equity.length).toBe(of('UK').length);
    for (const l of uk.translated) {
      expect(l.sources.some((x) => x.startsWith('fx_rates.csv'))).toBe(false);
      expect(l.translation).toBeUndefined();
    }
  });

  it('never uses opening or spot rates; no issues on real data', () => {
    const banned = ['fx_rates.csv:2', 'fx_rates.csv:5', 'fx_rates.csv:7', 'fx_rates.csv:10'];
    for (const l of [...us.translated, ...ind.translated]) for (const b of banned) expect(l.sources).not.toContain(b);
    expect(issues.all()).toHaveLength(0);
  });
});

describe('translateLines guards', () => {
  const ln = (code: string, amount: string | null): Line => ({
    entity: 'FR', code, currency: 'USD', sources: ['tb_fr.csv:2'],
    ...(amount === null ? { amount: null, nullReason: 'bad input' } : { amount: new Decimal(amount) }),
  });

  it('no P&L rate type for entity → null amounts + one FX_RATE_MISSING', () => {
    const issues = new IssuesLog();
    const r = translateLines([ln('4100', '-10'), ln('5100', '5'), ln('6100', '5')], 'FR', { issues, periodEnd: END });
    expect(r.translated.every((l) => l.amount === null && l.nullReason)).toBe(true);
    expect(issues.all().map((i) => i.code)).toEqual(['FX_RATE_MISSING']);
  });

  it('unclassifiable code → FX_UNCLASSIFIED, null amount', () => {
    const issues = new IssuesLog();
    const r = translateLines([ln('9999', '10')], 'FR', { issues, periodEnd: END });
    expect(r.translated[0]!.amount).toBeNull();
    expect(issues.all()[0]).toMatchObject({ code: 'FX_UNCLASSIFIED', action: 'blocked' });
  });

  it('null input amount stays null with its reason', () => {
    const issues = new IssuesLog();
    const r = translateLines([ln('1100', null)], 'FR', { issues, periodEnd: END });
    expect(r.translated[0]!.amount).toBeNull();
    expect(r.translated[0]!.nullReason).toBe('bad input');
  });
});
