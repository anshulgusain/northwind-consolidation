import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { IssuesLog } from '../issues.js';
import type { JournalSummary } from '../journals.js';
import type { PipelineConfig } from '../pipeline.js';
import { readCsv, source } from '../parsers/csv.js';
import { mappingReviewInput, MappingSuggestionSchema } from './reviewMappings.js';
import { journalReviewInput, JournalFindingSchema } from './reviewJournals.js';

// Saved review files are AI output (and could be hand-edited): validate their shape before use.
const Header = { model: z.string(), date: z.string(), input_hash: z.string(), error: z.string().optional() };
const MappingFile = z.object({
  kind: z.literal('mapping_review'), ...Header,
  suggestions: z.array(MappingSuggestionSchema.extend({ alreadyOverridden: z.string().nullable() })),
});
const JournalFile = z.object({
  kind: z.literal('journal_review'), ...Header,
  findings: z.array(JournalFindingSchema.extend({ status: z.string() })),
});

function load<T>(path: string, schema: z.ZodType<T>, issues: IssuesLog): T | null {
  if (!existsSync(path)) return null;
  const file = basename(path);
  try {
    const checked = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (checked.success) return checked.data;
    issues.flagged({ code: 'AI_REVIEW_INVALID', message: `${file} does not have the expected shape; ignored`, sources: [file], details: { error: checked.error.message.slice(0, 500) } });
  } catch (e) {
    issues.flagged({ code: 'AI_REVIEW_INVALID', message: `${file} is not valid JSON; ignored`, sources: [file], details: { error: (e as Error).message } });
  }
  return null;
}

function header(kind: string, f: { model: string; date: string; input_hash: string; error?: string }, file: string, currentHash: string, issues: IssuesLog) {
  if (f.input_hash !== currentHash) {
    issues.flagged({
      code: 'AI_REVIEW_STALE',
      message: `${file} (${f.model}, ${f.date}) was made from different inputs than this run; run with --ai-refresh to review the current data`,
      sources: [file],
      details: { kind, saved_input_hash: f.input_hash, current_input_hash: currentHash },
    });
  }
  if (f.error) issues.flagged({ code: 'AI_REVIEW_FAILED', message: `${file}: ${f.error}`, sources: [file], details: { kind, model: f.model, date: f.date } });
}

/**
 * Adds saved AI review results to the issues log as flagged suggestions. No API calls.
 * Only issues are added: nothing here can change a line, a figure or a decision.
 */
export function addAiReviewIssues(opts: { aiDir: string; config: PipelineConfig; summary: JournalSummary; issues: IssuesLog }): void {
  const { aiDir, config, issues } = opts;

  const mPath = join(aiDir, 'mapping_review.json');
  const m = load(mPath, MappingFile, issues);
  if (m) {
    const file = basename(mPath);
    header('mapping_review', m, file, mappingReviewInput({ mapPaths: config.maps, coaPath: config.coaPath }).input_hash, issues);
    for (const s of m.suggestions) {
      const mapPath = config.maps[s.entity];
      const hit = mapPath ? readCsv(mapPath).find((r) => r.row.local_code === s.localCode) : undefined;
      issues.flagged({
        code: 'AI_SUGGESTION',
        message: `AI suggestion: ${s.entity} ${s.localCode} "${s.localName}" is mapped to ${s.mappedTo}; ${m.model} suggests ${s.suggested} (${s.confidence}): ${s.reason}`
          + `${s.alreadyOverridden ? ` Already covered by override ${s.alreadyOverridden}.` : ''} Not applied.`,
        entity: s.entity,
        account: s.localCode,
        sources: [hit && mapPath ? source(mapPath, hit.line) : basename(mapPath ?? file), file],
        details: { kind: 'mapping_review', model: m.model, date: m.date, mappedTo: s.mappedTo, suggested: s.suggested, confidence: s.confidence, reason: s.reason, alreadyOverridden: s.alreadyOverridden },
      });
    }
  }

  const jPath = join(aiDir, 'journal_review.json');
  const j = load(jPath, JournalFile, issues);
  if (j) {
    const file = basename(jPath);
    header('journal_review', j, file, journalReviewInput({ adjustmentsPath: config.adjustmentsPath, summary: opts.summary }).input_hash, issues);
    for (const f of j.findings) {
      issues.flagged({
        code: 'AI_SUGGESTION',
        message: `AI suggestion: ${f.journal_id} (${f.status}) ${f.concern.replace(/_/g, ' ')}; ${j.model} suggests ${f.suggested_decision.replace('_', ' ')}: ${f.reason} Not applied.`,
        sources: [`${basename(config.adjustmentsPath)}#${f.journal_id}`, file],
        details: { kind: 'journal_review', model: j.model, date: j.date, concern: f.concern, suggested_decision: f.suggested_decision, reason: f.reason },
      });
    }
  }
}
