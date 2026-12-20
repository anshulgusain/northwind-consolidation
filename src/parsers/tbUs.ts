import type { Line } from '../types.js';
import { readCsv, parseMoney, source, missingCode, badAmount, type ParseContext } from './csv.js';

/** US TB: debit / credit columns. Amount = debit − credit (debit positive). */
export function parseTbUs(path: string, ctx: ParseContext): Line[] {
  const lines: Line[] = [];
  for (const { row, line } of readCsv(path)) {
    const src = source(path, line);
    const code = row.account_code;
    if (missingCode(code, src, ctx)) continue;
    const base = { entity: ctx.entity, code: code!, name: row.account_name, currency: ctx.currency, sources: [src] };

    const debit = parseMoney(row.debit);
    const credit = parseMoney(row.credit);
    if (debit === null || credit === null) {
      const nullReason = badAmount({ debit: row.debit, credit: row.credit }, code!, src, ctx);
      lines.push({ ...base, amount: null, nullReason });
      continue;
    }
    if (!debit.isZero() && !credit.isZero()) {
      ctx.issues.flagged({
        code: 'TB_BOTH_SIDES',
        message: 'Row has both debit and credit; netted',
        entity: ctx.entity,
        account: code!,
        sources: [src],
        details: { debit, credit },
      });
    }
    lines.push({ ...base, amount: debit.minus(credit) });
  }
  return lines;
}
