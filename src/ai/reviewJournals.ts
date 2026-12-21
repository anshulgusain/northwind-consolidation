import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { IssuesLog } from '../issues.js';
import type { JournalSummary } from '../journals.js';
import { jsonSchemaFor, type AiClient } from './client.js';
import { SUGGESTIONS_ONLY, hashJson, isoDate, validReason, writeReview } from './common.js';
import { assertNotInData } from '../outputs.js';

const SYSTEM = [
  'You review year-end manual journals for a group consolidation.',
  'Each journal shows its lines and its current status from the automated rules (posted, rejected or held).',
  'Point out journals that look like duplicates, double counts of amounts already in the ledgers,',
  'wrong accounts, wrong periods, or unusual text. For each, give the journal_id, a concern,',
  'a suggested_decision ("hold" to ask a human to stop it, or "no_action") and a short reason.',
  'You cannot approve or post journals. Return no findings if nothing looks wrong.',
].join('\n');

const FindingSchema = z.strictObject({
  journal_id: z.string(),
  concern: z.enum(['possible_duplicate', 'possible_double_count', 'wrong_account', 'wrong_period', 'unusual_text', 'other']),
  // No "post": a suggestion can only ask for a hold, like journalDecisions (rule 7).
  suggested_decision: z.enum(['hold', 'no_action']),
  reason: z.string(),
});
const ReplySchema = z.strictObject({ findings: z.array(FindingSchema) });
const JSON_SCHEMA = jsonSchemaFor('journal_review', ReplySchema);
type Finding = z.infer<typeof FindingSchema>;

export interface JournalReview {
  kind: 'journal_review';
  model: string;
  date: string;
  input_hash: string;
  status: string;
  findings: (Finding & { status: string })[];
  rejected: { finding: Finding; why: string }[];
  error?: string;
  path: string;
}

/** What the journal reviewer sends and its hash. Also used to detect a stale saved review without calling the AI. */
export function journalReviewInput(opts: { adjustmentsPath: string; summary: JournalSummary }) {
  const statusOf = (id: string) =>
    opts.summary.posted.includes(id) ? 'posted' : opts.summary.rejected.includes(id) ? 'rejected' : opts.summary.held.includes(id) ? 'held' : 'unknown';

  // The file is untrusted: pass its text through as data only (inside <data>), never into the instructions.
  const raw = JSON.parse(readFileSync(opts.adjustmentsPath, 'utf8')) as { entries?: Record<string, unknown>[] };
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const ids = new Set(entries.map((e) => e.id).filter((x): x is string => typeof x === 'string'));
  const data = JSON.stringify({
    journals: entries.map((e) => ({
      id: e.id, entity: e.entity, date: e.date, description: e.description, prepared_by: e.prepared_by,
      status: typeof e.id === 'string' ? statusOf(e.id) : 'unknown',
      lines: Array.isArray(e.lines) ? e.lines : [],
    })),
  }, null, 1);
  return { system: SYSTEM, data, ids, statusOf, input_hash: hashJson({ system: SYSTEM, data, schema: JSON_SCHEMA }) };
}

export { FindingSchema as JournalFindingSchema };

export async function reviewJournals(opts: {
  client: AiClient;
  adjustmentsPath: string;
  summary: JournalSummary;
  outDir?: string;
  now?: () => Date;
  issues: IssuesLog;
}): Promise<JournalReview> {
  const outDir = opts.outDir ?? 'config/ai';
  assertNotInData(outDir);
  const { data, ids, statusOf, input_hash } = journalReviewInput(opts);

  const reply = await opts.client.reviewJson(SYSTEM, data, JSON_SCHEMA, ReplySchema);

  const findings: JournalReview['findings'] = [];
  const rejected: JournalReview['rejected'] = [];
  for (const f of reply?.findings ?? []) {
    const why = !ids.has(f.journal_id) ? `journal ${f.journal_id} is not in adjustments.json` : validReason(f.reason);
    if (why) { rejected.push({ finding: f, why }); continue; }
    findings.push({ ...f, reason: f.reason.trim(), status: statusOf(f.journal_id) });
  }

  const review: Omit<JournalReview, 'path'> = {
    kind: 'journal_review',
    model: opts.client.model,
    date: isoDate((opts.now ?? (() => new Date()))()),
    input_hash,
    status: SUGGESTIONS_ONLY,
    findings,
    rejected,
    ...(reply === null ? { error: 'AI response invalid or request failed; see issues' } : {}),
  };
  const path = writeReview(outDir, 'journal_review.json', review);
  return { ...review, path };
}
