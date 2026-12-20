import type { Line } from '../types.js';
import { readCsv, parseMoney, source, missingCode, badAmount, type ParseContext } from './csv.js';

/** UK TB: signed balance (debit positive). Keeps cost centre and transaction-currency detail. */
export function parseTbUk(path: string, ctx: ParseContext): Line[] {
  const lines: Line[] = [];
  for (const { row, line } of readCsv(path)) {
    const src = source(path, line);
    const code = row.nominal_code;
    if (missingCode(code, src, ctx)) continue;

    const l: Line = { entity: ctx.entity, code: code!, name: row.description, currency: ctx.currency, amount: null, sources: [src] };
    if (row.cost_centre) l.costCentre = row.cost_centre;
    if (row.txn_currency && row.txn_currency !== ctx.currency) {
      l.txnCurrency = row.txn_currency;
      const txn = parseMoney(row.txn_amount);
      if (txn === null) {
        ctx.issues.flagged({
          code: 'TB_BAD_TXN_AMOUNT',
          message: `Foreign-currency row has unparseable txn_amount: ${JSON.stringify(row.txn_amount)}`,
          entity: ctx.entity,
          account: code!,
          sources: [src],
        });
      } else {
        l.txnAmount = txn;
      }
    }

    const balance = parseMoney(row.balance);
    if (balance === null) l.nullReason = badAmount(row.balance, code!, src, ctx);
    else l.amount = balance;
    lines.push(l);
  }
  return lines;
}
