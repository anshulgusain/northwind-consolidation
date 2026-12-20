import type { Decimal } from 'decimal.js';
import type { IssuesLog } from '../issues.js';
import { readCsv, parseMoney, source } from './csv.js';

export interface IcRow {
  reportingEntity: string;
  counterparty: string;
  docRef: string;
  docDate: string;
  docCurrency: string;
  docAmount: Decimal;
  bookedCurrency: string;
  bookedAmount: Decimal | null;
  /** Untrusted free text. */
  description: string;
  source: string;
}

export function parseIntercompany(path: string, issues: IssuesLog): IcRow[] {
  const out: IcRow[] = [];
  for (const { row, line } of readCsv(path)) {
    const src = source(path, line);
    const docAmount = parseMoney(row.doc_amount);
    if (!row.reporting_entity || !row.counterparty || !row.doc_ref || !row.doc_currency || docAmount === null) {
      issues.blocked({
        code: 'IC_BAD_ROW',
        message: 'Intercompany row is missing entity, counterparty, doc_ref, currency or a valid doc_amount; skipped',
        sources: [src],
      });
      continue;
    }
    out.push({
      reportingEntity: row.reporting_entity,
      counterparty: row.counterparty,
      docRef: row.doc_ref,
      docDate: row.doc_date ?? '',
      docCurrency: row.doc_currency,
      docAmount,
      bookedCurrency: row.booked_currency ?? '',
      bookedAmount: parseMoney(row.booked_amount),
      description: row.description ?? '',
      source: src,
    });
  }
  return out;
}
