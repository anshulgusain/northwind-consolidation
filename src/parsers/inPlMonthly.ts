import { Decimal } from 'decimal.js';
import type { Line } from '../types.js';
import { readCsv, parseMoney, source, missingCode, badAmount, type ParseContext } from './csv.js';

export type MonthlyLine = Line & { month: string };

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** India monthly P&L: unsigned amount + Dr/Cr per month. Dr → +amount, Cr → −amount. */
export function parseInPlMonthly(path: string, ctx: ParseContext): MonthlyLine[] {
  const out: MonthlyLine[] = [];
  for (const { row, line } of readCsv(path)) {
    const src = source(path, line);
    const code = row.ledger_code;
    if (missingCode(code, src, ctx)) continue;
    const month = row.month ?? '';
    const base = { entity: ctx.entity, code: code!, name: row.ledger_name, currency: ctx.currency, month, sources: [src] };

    if (!MONTH_RE.test(month)) {
      const nullReason = `Unrecognised month: ${JSON.stringify(row.month)} (expected YYYY-MM)`;
      ctx.issues.blocked({ code: 'PL_BAD_MONTH', message: nullReason, entity: ctx.entity, account: code!, sources: [src] });
      out.push({ ...base, amount: null, nullReason });
      continue;
    }
    const amount = parseMoney(row.amount);
    if (amount === null) {
      out.push({ ...base, amount: null, nullReason: badAmount(row.amount, code!, src, ctx) });
      continue;
    }
    const side = row.dr_cr;
    if (side !== 'Dr' && side !== 'Cr') {
      const nullReason = `Unrecognised dr_cr: ${JSON.stringify(side)}`;
      ctx.issues.blocked({ code: 'TB_BAD_DRCR', message: nullReason, entity: ctx.entity, account: code!, sources: [src] });
      out.push({ ...base, amount: null, nullReason });
      continue;
    }
    out.push({ ...base, amount: side === 'Dr' ? amount : amount.neg() });
  }
  return out;
}

/** Profit (credit-positive) for months from..to inclusive. Throws if any row in range has a null amount. */
export function profitForMonths(rows: MonthlyLine[], from: string, to: string): Decimal {
  let total = new Decimal(0);
  for (const r of rows) {
    if (r.month < from || r.month > to) continue;
    if (r.amount === null) throw new Error(`Null amount in range at ${r.sources.join(',')}`);
    total = total.plus(r.amount);
  }
  return total.neg();
}
