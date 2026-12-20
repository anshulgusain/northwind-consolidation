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
