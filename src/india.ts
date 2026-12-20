import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import type { ParseContext } from './parsers/csv.js';
import { parseTbIn } from './parsers/tbIn.js';
import { parseInPlMonthly, type MonthlyLine } from './parsers/inPlMonthly.js';

export interface IndiaOptions {
  tbPath: string;
  plPath: string;
  /** YYYY-MM-DD. Must be the 1st of a month: monthly data cannot be split mid-month. */
  acquisitionDate: string;
  /** YYYY-MM-DD, group period end. */
  periodEnd: string;
  /** India reserves account that receives the pre-acquisition profit. */
  reservesCode?: string;
  ctx: ParseContext;
}

/** Sums a group of lines; null if any amount is null. Keeps every source. */
function aggregate(rows: Line[]): { amount: Decimal | null; sources: string[] } {
  const sources = rows.flatMap((r) => r.sources);
  if (rows.some((r) => r.amount === null)) return { amount: null, sources };
  return { amount: rows.reduce((t, r) => t.plus(r.amount!), new Decimal(0)), sources };
}

/**
 * India lines for the group: balance sheet from tb_in (FY25 YTD), P&L for the post-acquisition
 * months only (from in_pl_monthly), and the pre-acquisition profit (FY start → acquisition) added
 * to reserves as a separate line so the entity still balances. (Decision confirmed by user.)
 */
export function buildIndiaLines(opts: IndiaOptions): Line[] {
  const { ctx } = opts;
  const reservesCode = opts.reservesCode ?? 'IN-RE';
  const tb = parseTbIn(opts.tbPath, ctx);
  const monthly = parseInPlMonthly(opts.plPath, ctx);

  // P&L codes = codes that have monthly rows. Everything else in tb_in is balance sheet.
  const plCodes = [...new Set(monthly.map((m) => m.code))];
  const bs = tb.filter((l) => !plCodes.includes(l.code));

  // Reconcile: monthly total per code must equal tb_in YTD exactly.
  for (const code of plCodes) {
    const rows = monthly.filter((m) => m.code === code);
    const m = aggregate(rows);
    const t = tb.filter((l) => l.code === code);
    const tbAmount = t.length === 1 ? t[0]!.amount : null;
    if (m.amount === null || tbAmount === null || !m.amount.equals(tbAmount)) {
      ctx.issues.blocked({
        code: 'IN_PL_RECONCILIATION',
        message: `Monthly P&L for ${code} does not reconcile to tb_in YTD`,
        entity: ctx.entity,
        account: code,
        sources: [...t.flatMap((l) => l.sources), ...m.sources],
        details: { monthlyTotal: m.amount, tbAmount, tbRows: t.length },
      });
    }
  }

  const plSources = (code: string) => monthly.filter((m) => m.code === code).flatMap((m) => m.sources);
  const meta = (code: string) => monthly.find((m) => m.code === code)!;

  // Monthly data cannot be split mid-month: refuse rather than estimate.
  if (opts.acquisitionDate.slice(8) !== '01') {
    const nullReason = `Acquisition date ${opts.acquisitionDate} is not the 1st of a month; monthly P&L cannot be split`;
    ctx.issues.blocked({ code: 'IN_MID_MONTH_ACQUISITION', message: nullReason, entity: ctx.entity, sources: monthly.flatMap((m) => m.sources).slice(0, 1) });
    return [
      ...bs,
      ...plCodes.map((code) => ({ entity: ctx.entity, code, name: meta(code).name, currency: ctx.currency, amount: null, nullReason, sources: plSources(code) })),
    ];
  }

  const acqMonth = opts.acquisitionDate.slice(0, 7);
  const endMonth = opts.periodEnd.slice(0, 7);
  const pre: MonthlyLine[] = [];
  const post: MonthlyLine[] = [];
  for (const m of monthly) {
    if (m.month < acqMonth) pre.push(m);
    else if (m.month <= endMonth) post.push(m);
    else {
      ctx.issues.flagged({ code: 'IN_PL_AFTER_PERIOD', message: `Monthly row ${m.month} is after period end; excluded`, entity: ctx.entity, account: m.code, sources: m.sources });
    }
  }

  const plLines: Line[] = plCodes.flatMap((code) => {
    const rows = post.filter((m) => m.code === code);
    if (rows.length === 0) return [];
    const { amount, sources } = aggregate(rows);
    const line: Line = { entity: ctx.entity, code, name: meta(code).name, currency: ctx.currency, amount, sources };
    if (amount === null) line.nullReason = 'One or more monthly rows have no amount';
    return [line];
  });

  const out = [...bs, ...plLines];
  if (pre.length > 0) {
    const { amount, sources } = aggregate(pre);
    const from = pre.reduce((a, m) => (m.month < a ? m.month : a), pre[0]!.month);
    const to = pre.reduce((a, m) => (m.month > a ? m.month : a), pre[0]!.month);
    const line: Line = {
      entity: ctx.entity,
      code: reservesCode,
      name: `Pre-acquisition profit ${from} to ${to}`,
      currency: ctx.currency,
      amount,
      sources,
    };
    if (amount === null) line.nullReason = 'One or more pre-acquisition monthly rows have no amount';
    out.push(line);
    ctx.issues.assumed({
      code: 'IN_PRE_ACQ_PROFIT_TO_RESERVES',
      message: `P&L ${from} to ${to} is pre-acquisition; posted to ${reservesCode} as a separate line (user decision)`,
      entity: ctx.entity,
      account: reservesCode,
      sources,
      details: { profit: amount === null ? null : amount.neg() },
    });
  }
  return out;
}
