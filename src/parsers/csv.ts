import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parse } from 'csv-parse/sync';
import { Decimal } from 'decimal.js';
import type { IssuesLog } from '../issues.js';

export interface ParseContext {
  entity: string;
  currency: string;
  issues: IssuesLog;
}

export interface CsvRow {
  row: Record<string, string>;
  /** Physical line in the file (header = 1). */
  line: number;
}

/** Reads a CSV with headers; every row carries its physical line number. */
export function readCsv(path: string): CsvRow[] {
  const records = parse(readFileSync(path, 'utf8'), {
    columns: true,
    trim: true,
    skip_empty_lines: true,
    bom: true,
    info: true,
  }) as { record: Record<string, string>; info: { lines: number } }[];
  return records.map((r) => ({ row: r.record, line: r.info.lines }));
}

const MONEY_RE = /^-?\d+(\.\d+)?$/;

/** Strict money parse: plain decimal string only. Anything else → null (never coerced). */
export function parseMoney(raw: string | undefined): Decimal | null {
  if (raw === undefined) return null;
  const s = raw.trim();
  return MONEY_RE.test(s) ? new Decimal(s) : null;
}

export const source = (path: string, line: number): string => `${basename(path)}:${line}`;

/** Logs a missing account code; returns true if the row must be skipped. */
export function missingCode(code: string | undefined, src: string, ctx: ParseContext): boolean {
  if (code) return false;
  ctx.issues.blocked({
    code: 'TB_MISSING_CODE',
    message: 'Trial balance row has no account code; row skipped',
    entity: ctx.entity,
    sources: [src],
  });
  return true;
}

export function badAmount(raw: unknown, account: string, src: string, ctx: ParseContext): string {
  const reason = `Unparseable amount: ${JSON.stringify(raw)}`;
  ctx.issues.blocked({
    code: 'TB_BAD_AMOUNT',
    message: reason,
    entity: ctx.entity,
    account,
    sources: [src],
  });
  return reason;
}
