import { Decimal } from 'decimal.js';
import { readCsv, parseMoney, source } from './parsers/csv.js';

/** One row of fx_rates.csv: `rate` units of `quote` per 1 `base`. */
export interface FxRate {
  base: string;
  quote: string;
  type: string;
  rate: Decimal;
  asOf: string;
  source: string;
}

export function loadFxRates(path: string): FxRate[] {
  return readCsv(path).map(({ row, line }) => {
    const src = source(path, line);
    const rate = parseMoney(row.rate);
    const base = row.base_currency ?? '';
    const quote = row.quote_currency ?? '';
    if (rate === null || rate.lte(0)) throw new Error(`Invalid rate at ${src}: ${JSON.stringify(row.rate)}`);
    const convention = row.convention;
    if (convention && convention !== `${quote} per 1 ${base}`) {
      throw new Error(`Unexpected convention at ${src}: ${JSON.stringify(convention)}`);
    }
    return { base, quote, type: row.rate_type ?? '', rate, asOf: row.as_of ?? '', source: src };
  });
}

type Leg = { op: 'mul' | 'div'; rate: Decimal; source: string };

function leg(rates: FxRate[], from: string, to: string): Leg | null {
  const div = rates.find((r) => r.base === to && r.quote === from); // "from per 1 to" → divide
  if (div) return { op: 'div', rate: div.rate, source: div.source };
  const mul = rates.find((r) => r.base === from && r.quote === to); // "to per 1 from" → multiply
  if (mul) return { op: 'mul', rate: mul.rate, source: mul.source };
  return null;
}

const apply = (amount: Decimal, l: Leg) => (l.op === 'mul' ? amount.times(l.rate) : amount.div(l.rate));

/**
 * Converts `amount` from → to using ONLY rates of `rateType` (never another type).
 * If `asOf` is given, only rows with that as_of are used (closing must be at period end).
 * Direct rate first; otherwise the policy-2 cross rate: the product of two given rates of
 * the same type through one intermediate currency. Returns null when no rate exists.
 */
export function convert(
  rates: FxRate[], amount: Decimal, from: string, to: string, rateType: string, asOf?: string,
): { value: Decimal; sources: string[] } | null {
  if (from === to) return { value: amount, sources: [] };
  const usable = rates.filter((r) => r.type === rateType && (asOf === undefined || r.asOf === asOf));

  const direct = leg(usable, from, to);
  if (direct) return { value: apply(amount, direct), sources: [direct.source] };

  const currencies = [...new Set(usable.flatMap((r) => [r.base, r.quote]))].filter((c) => c !== from && c !== to);
  for (const via of currencies) {
    const l1 = leg(usable, from, via);
    const l2 = leg(usable, via, to);
    if (!l1 || !l2) continue;
    const sources = [l1.source, l2.source];
    // Same direction: apply the product of the two rates once (policy 2).
    if (l1.op === l2.op) return { value: apply(amount, { op: l1.op, rate: l1.rate.times(l2.rate), source: '' }), sources };
    return { value: apply(apply(amount, l1), l2), sources };
  }
  return null;
}

/** Rate types present in the file for a currency pair (either direction). For issue details. */
export function availableRateTypes(rates: FxRate[], a: string, b: string): string[] {
  return [...new Set(rates.filter((r) => (r.base === a && r.quote === b) || (r.base === b && r.quote === a)).map((r) => r.type))];
}
