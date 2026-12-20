import type { Line } from '../types.js';
import { readCsv, parseMoney, source, missingCode, badAmount, type ParseContext } from './csv.js';

/** India TB: unsigned amount + Dr/Cr. Dr → +amount, Cr → −amount. */
export function parseTbIn(path: string, ctx: ParseContext): Line[] {
  const lines: Line[] = [];
  for (const { row, line } of readCsv(path)) {
    const src = source(path, line);
    const code = row.ledger_code;
    if (missingCode(code, src, ctx)) continue;
    const base = { entity: ctx.entity, code: code!, name: row.ledger_name, currency: ctx.currency, sources: [src] };

    const amount = parseMoney(row.amount);
    if (amount === null) {
      lines.push({ ...base, amount: null, nullReason: badAmount(row.amount, code!, src, ctx) });
      continue;
    }
    const side = row.dr_cr;
    if (side !== 'Dr' && side !== 'Cr') {
      const nullReason = `Unrecognised dr_cr: ${JSON.stringify(side)}`;
      ctx.issues.blocked({ code: 'TB_BAD_DRCR', message: nullReason, entity: ctx.entity, account: code!, sources: [src] });
      lines.push({ ...base, amount: null, nullReason });
      continue;
    }
    lines.push({ ...base, amount: side === 'Dr' ? amount : amount.neg() });
  }
  return lines;
}
