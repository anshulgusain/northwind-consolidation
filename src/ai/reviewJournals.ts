import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import type { IssuesLog } from '../issues.js';
import type { JournalSummary } from '../journals.js';
import { jsonSchemaFor, type AiClient } from './client.js';
import { SUGGESTIONS_ONLY, hashJson, isoDate, validReason, writeReview } from './common.js';
import { assertNotInData } from '../outputs.js';

const SYSTEM = [
  'You review year-end manual journals for a group consolidation, judging each journal on its own content.',
  'You also get India\'s monthly P&L (in_pl_monthly.csv), so you can see what is already in the ledgers for each month.',
  'Point out journals that look like duplicates of another journal, double counts of amounts already in the monthly P&L,',
  'wrong accounts, wrong periods (the group year is 1 January to 31 December 2024), or unusual text.',
  'For each, give the journal_id, a concern, a suggested_decision ("hold" to ask a human to stop it, or "no_action")',
  'and a short reason. You cannot approve or post journals. Return no findings if nothing looks wrong.',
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

export interface ComparisonRow {
  journal_id: string;
  rules_status: string;
  ai_concerns: string[];
}

export interface JournalReview {
  kind: 'journal_review';
  model: string;
  date: string;
  input_hash: string;
  status: string;
  findings: (Finding & { rules_status: string })[];
  rejected: { finding: Finding; why: string }[];
  /** AI (journals it would hold) vs the rules (journals held or rejected). */
  comparison: { agreed: ComparisonRow[]; ai_only_concerns: ComparisonRow[]; rules_only_holds: ComparisonRow[] };
  error?: string;
  path: string;
}

/**
 * What the journal reviewer sends and its hash. Content only: the rules' outcome (posted/held/rejected)
 * is deliberately NOT sent, so it can't bias the AI. Also used to detect a stale saved review.
 */
export function journalReviewInput(opts: { adjustmentsPath: string; inPlMonthlyPath: string }) {
  // Both files are untrusted: passed as data only (inside <data>), never into the instructions.
  const raw = JSON.parse(readFileSync(opts.adjustmentsPath, 'utf8')) as { entries?: Record<string, unknown>[] };
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const ids = new Set(entries.map((e) => e.id).filter((x): x is string => typeof x === 'string'));
  const journals = JSON.stringify(entries.map((e) => ({
    id: e.id, entity: e.entity, date: e.date, description: e.description, prepared_by: e.prepared_by,
    lines: Array.isArray(e.lines) ? e.lines : [],
  })), null, 1);
  const monthly = readFileSync(opts.inPlMonthlyPath, 'utf8').trimEnd();
  const data = `### ${basename(opts.adjustmentsPath)} (journals)\n${journals}\n\n### ${basename(opts.inPlMonthlyPath)}\n${monthly}`;
  return { system: SYSTEM, data, ids, input_hash: hashJson({ system: SYSTEM, data, schema: JSON_SCHEMA }) };
}

export { FindingSchema as JournalFindingSchema };

export async function reviewJournals(opts: {
  client: AiClient;
  adjustmentsPath: string;
  inPlMonthlyPath: string;
  /** The rules' outcome: used only to annotate and compare results, never sent to the AI. */
  summary: JournalSummary;
  outDir?: string;
  now?: () => Date;
  issues: IssuesLog;
}): Promise<JournalReview> {
  const outDir = opts.outDir ?? 'config/ai';
  assertNotInData(outDir);
  const { data, ids, input_hash } = journalReviewInput(opts);

  const reply = await opts.client.reviewJson(SYSTEM, data, JSON_SCHEMA, ReplySchema);

  const rulesStatus = (id: string) =>
    opts.summary.posted.includes(id) ? 'posted' : opts.summary.rejected.includes(id) ? 'rejected' : opts.summary.held.includes(id) ? 'held' : 'unknown';
  const findings: JournalReview['findings'] = [];
  const rejected: JournalReview['rejected'] = [];
  for (const f of reply?.findings ?? []) {
    const why = !ids.has(f.journal_id) ? `journal ${f.journal_id} is not in adjustments.json` : validReason(f.reason);
    if (why) { rejected.push({ finding: f, why }); continue; }
    findings.push({ ...f, reason: f.reason.trim(), rules_status: rulesStatus(f.journal_id) });
  }

  const review: Omit<JournalReview, 'path'> = {
    kind: 'journal_review',
    model: opts.client.model,
    date: isoDate((opts.now ?? (() => new Date()))()),
    input_hash,
    status: SUGGESTIONS_ONLY,
    findings,
    rejected,
    comparison: compare(findings, opts.summary, rulesStatus),
    ...(reply === null ? { error: 'AI response invalid or request failed; see issues' } : {}),
  };
  const path = writeReview(outDir, 'journal_review.json', review);
  return { ...review, path };
}

/**
 * AI vs rules. AI concern = a journal the AI would hold. Rules stopped = held or rejected.
 * agreed: both; ai_only_concerns: AI would hold, rules posted it; rules_only_holds: rules stopped it, AI didn't.
 */
function compare(findings: JournalReview['findings'], summary: JournalSummary, rulesStatus: (id: string) => string): JournalReview['comparison'] {
  const aiHold = new Map<string, string[]>();
  for (const f of findings) {
    if (f.suggested_decision !== 'hold') continue;
    aiHold.set(f.journal_id, [...new Set([...(aiHold.get(f.journal_id) ?? []), f.concern])].sort());
  }
  const rulesStopped = new Set([...summary.held, ...summary.rejected]);
  const row = (id: string): ComparisonRow => ({ journal_id: id, rules_status: rulesStatus(id), ai_concerns: aiHold.get(id) ?? [] });
  const byId = (a: ComparisonRow, b: ComparisonRow) => a.journal_id.localeCompare(b.journal_id);
  return {
    agreed: [...aiHold.keys()].filter((id) => rulesStopped.has(id)).map(row).sort(byId),
    ai_only_concerns: [...aiHold.keys()].filter((id) => !rulesStopped.has(id)).map(row).sort(byId),
    rules_only_holds: [...rulesStopped].filter((id) => !aiHold.has(id)).map(row).sort(byId),
  };
}
