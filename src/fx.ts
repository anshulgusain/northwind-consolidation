import { Decimal } from 'decimal.js';
import { basename } from 'node:path';
import { readCsv, parseMoney, source } from './parsers/csv.js';
import type { IssuesLog } from './issues.js';
import type { Line } from './types.js';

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

// ---------- getRate / translateLines (policy 2) ----------


export const DEFAULT_FX_PATH = 'data/fx_rates.csv';
const PIVOT = 'USD';

const rateCache = new Map<string, FxRate[]>();
const ratesAt = (path: string) => {
  if (!rateCache.has(path)) rateCache.set(path, loadFxRates(path));
  return rateCache.get(path)!;
};

export interface GetRateOptions {
  issues: IssuesLog;
  path?: string;
  /** Only rows with this as_of are used (pass the period end for closing). */
  asOf?: string;
  entity?: string;
}

/** `to` per 1 `from`, from a direct row or its reverse (1 / rate). Same type only. */
function directRate(rows: FxRate[], from: string, to: string): { rate: Decimal; source: string } | null {
  const d = rows.find((r) => r.base === from && r.quote === to);
  if (d) return { rate: d.rate, source: d.source };
  const rev = rows.find((r) => r.base === to && r.quote === from);
  if (rev) return { rate: new Decimal(1).div(rev.rate), source: rev.source };
  return null;
}

/**
 * Rate as units of `to` per 1 `from`, of exactly `type`. If not given directly, derived as the
 * product of two given rates of the SAME type via USD (policy 2). Never falls back to another
 * rate type: missing → null + FX_RATE_MISSING (blocked).
 */
export function getRate(from: string, to: string, type: string, opts: GetRateOptions): { rate: Decimal; sources: string[] } | null {
  if (from === to) return { rate: new Decimal(1), sources: [] };
  const all = ratesAt(opts.path ?? DEFAULT_FX_PATH);
  const rows = all.filter((r) => r.type === type && (opts.asOf === undefined || r.asOf === opts.asOf));

  const direct = directRate(rows, from, to);
  if (direct) return { rate: direct.rate, sources: [direct.source] };

  if (from !== PIVOT && to !== PIVOT) {
    const a = directRate(rows, from, PIVOT);
    const b = directRate(rows, PIVOT, to);
    if (a && b) return { rate: a.rate.times(b.rate), sources: [a.source, b.source] };
  }

  opts.issues.blocked({
    code: 'FX_RATE_MISSING',
    message: `No ${type} rate for ${from}/${to}${opts.asOf ? ` as of ${opts.asOf}` : ''} (direct or via ${PIVOT}); no other rate type is used`,
    ...(opts.entity ? { entity: opts.entity } : {}),
    sources: [basename(opts.path ?? DEFAULT_FX_PATH)],
    details: { from, to, type, asOf: opts.asOf ?? null, availableTypes: availableRateTypes(all, from, to) },
  });
  return null;
}

export interface TranslateContext {
  issues: IssuesLog;
  /** YYYY-MM-DD: closing rates must be as of this date. */
  periodEnd: string;
  fxPath?: string;
  /** Entity → P&L rate type. Policy 2: US FY2024 average, India H2 average. */
  plRateTypes?: Record<string, string>;
}

export const DEFAULT_PL_RATE_TYPES: Record<string, string> = { US: 'average', IN: 'h2_average' };
const PRESENTATION = 'GBP';

/**
 * Translates one entity's lines (group codes) into GBP (policy 2):
 * 1xxx/2xxx at closing, 4xxx–8xxx at the entity's average-type rate.
 * Equity (3xxx) is returned separately, untranslated, for the equity rollforward.
 * GBP lines are unchanged. Full decimal.js precision, no rounding.
 */
export function translateLines<T extends Line>(lines: T[], entity: string, ctx: TranslateContext): { translated: T[]; equity: T[] } {
  const plTypes = ctx.plRateTypes ?? DEFAULT_PL_RATE_TYPES;
  const translated: T[] = [];
  const equity: T[] = [];
  const rateMemo = new Map<string, { rate: Decimal; sources: string[] } | null>();
  const missingPlType = new Set<string>();

  const rateFor = (currency: string, type: string) => {
    const k = `${currency}\u0000${type}`;
    if (!rateMemo.has(k)) {
      rateMemo.set(k, getRate(PRESENTATION, currency, type, {
        issues: ctx.issues, entity,
        ...(ctx.fxPath ? { path: ctx.fxPath } : {}),
        ...(type === 'closing' ? { asOf: ctx.periodEnd } : {}),
      }));
    }
    return rateMemo.get(k)!;
  };

  for (const l of lines) {
    if (l.entity !== entity) throw new Error(`translateLines(${entity}) received a ${l.entity} line (${l.sources.join(',')})`);
    const digit = l.code.charAt(0);
    if (digit === '3') { equity.push(l); continue; }
    if (l.currency === PRESENTATION) { translated.push(l); continue; }

    let type: string | undefined;
    if (digit === '1' || digit === '2') type = 'closing';
    else if (digit >= '4' && digit <= '8') {
      type = plTypes[entity];
      if (!type && !missingPlType.has(entity)) {
        missingPlType.add(entity);
        ctx.issues.blocked({
          code: 'FX_RATE_MISSING',
          message: `No P&L (average-type) rate configured for ${entity}; P&L not translated`,
          entity,
          sources: [...new Set(lines.filter((x) => /^[4-8]/.test(x.code)).flatMap((x) => x.sources))],
          details: { currency: l.currency },
        });
      }
    } else {
      ctx.issues.blocked({
        code: 'FX_UNCLASSIFIED',
        message: `${entity} ${l.code}: cannot tell BS / equity / P&L from the code; not translated`,
        entity,
        account: l.code,
        sources: l.sources,
      });
      translated.push({ ...l, amount: null, nullReason: `Account ${l.code} not classifiable for translation` });
      continue;
    }

    const r = type ? rateFor(l.currency, type) : null;
    if (!r) {
      translated.push({ ...l, amount: null, nullReason: `No ${type ?? 'P&L'} rate GBP/${l.currency}; not translated` });
      continue;
    }
    translated.push({
      ...l,
      currency: PRESENTATION,
      amount: l.amount === null ? null : l.amount.div(r.rate),
      translation: { fromCurrency: l.currency, fromAmount: l.amount, rate: r.rate, rateType: type! },
      sources: [...new Set([...l.sources, ...r.sources])],
    });
  }
  return { translated, equity };
}
