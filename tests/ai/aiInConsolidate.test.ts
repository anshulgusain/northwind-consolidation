import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IssuesLog } from '../../src/issues.js';
import { MockAiClient } from '../../src/ai/client.js';
import { reviewMappings } from '../../src/ai/reviewMappings.js';
import { reviewJournals } from '../../src/ai/reviewJournals.js';
import { runPipeline, DEFAULT_CONFIG } from '../../src/pipeline.js';
import { consolidate, consolidateWithAi, parseArgs, OUTPUT_FILES } from '../../src/index.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
type JsonIssue = { code: string; action: string; file: string; line: number | null; ref: string | null; problem: string; amount_affected: unknown };
const issuesOf = (dir: string) => JSON.parse(read(dir, 'issues.json')).issues as JsonIssue[];

const MAPPING_REPLY = { suggestions: [{ entity: 'UK', localCode: '2310', localName: 'x', mappedTo: '4100', suggested: '2300', reason: 'Deferred income is a liability', confidence: 'high' }] };
const JOURNAL_REPLY = { findings: [{ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', reason: 'Same as JE-014' }] };
const SUMMARY = runPipeline().journals.summary;

/** Saved reviews for the CURRENT inputs, written by the real reviewers with a mock AI. */
async function savedReviews(): Promise<string> {
  const aiDir = tmp('ai-');
  const issues = new IssuesLog();
  await reviewMappings({ client: new MockAiClient([MAPPING_REPLY], issues), mapPaths: DEFAULT_CONFIG.maps, coaPath: DEFAULT_CONFIG.coaPath, overridesPath: DEFAULT_CONFIG.overridesPath, outDir: aiDir, issues });
  await reviewJournals({ client: new MockAiClient([JOURNAL_REPLY], issues), adjustmentsPath: DEFAULT_CONFIG.adjustmentsPath, inPlMonthlyPath: DEFAULT_CONFIG.inPlMonthlyPath, summary: SUMMARY, outDir: aiDir, issues });
  return aiDir;
}

// Baseline: no AI reviews at all.
const BASE = tmp('base-');
consolidate({ outDir: BASE, quiet: true, aiDir: tmp('empty-ai-') });

function expectNumbersUnchanged(dir: string) {
  for (const f of OUTPUT_FILES.filter((x) => x !== 'issues.json')) expect(read(dir, f)).toBe(read(BASE, f));
  const strip = (xs: JsonIssue[]) => xs.filter((i) => !i.code.startsWith('AI_'));
  expect(strip(issuesOf(dir))).toEqual(strip(issuesOf(BASE)));
}

describe('consolidate reads saved AI reviews (no API calls)', () => {
  it('no review files → no AI issues', () => {
    expect(issuesOf(BASE).filter((i) => i.code.startsWith('AI_'))).toEqual([]);
  });

  it('saved suggestions become flagged AI_SUGGESTION issues; no number changes', async () => {
    const aiDir = await savedReviews();
    const out = tmp('out-');
    expect(consolidate({ outDir: out, quiet: true, aiDir }).exitCode).toBe(0);
    const ai = issuesOf(out).filter((i) => i.code.startsWith('AI_'));
    expect(ai.map((i) => [i.code, i.action])).toEqual([['AI_SUGGESTION', 'flagged'], ['AI_SUGGESTION', 'flagged']]);
    expect(ai[0]).toMatchObject({ file: 'map_uk.csv', line: 12, amount_affected: null });
    expect(ai[0]!.problem).toMatch(/2310.*2300.*not applied/i);
    expect(ai[1]).toMatchObject({ file: 'adjustments.json', ref: 'JE-019' });
    expectNumbersUnchanged(out);
  });

  it('input hash no longer matches → AI_REVIEW_STALE (flagged)', async () => {
    const aiDir = await savedReviews();
    const p = join(aiDir, 'mapping_review.json');
    writeFileSync(p, read(aiDir, 'mapping_review.json').replace(/"input_hash": "[0-9a-f]+"/, `"input_hash": "${'0'.repeat(64)}"`));
    const out = tmp('out-');
    consolidate({ outDir: out, quiet: true, aiDir });
    const stale = issuesOf(out).filter((i) => i.code === 'AI_REVIEW_STALE');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ action: 'flagged', file: 'mapping_review.json' });
    expectNumbersUnchanged(out);
  });

  it('unreadable review file → AI_REVIEW_INVALID, ignored; no number changes', () => {
    const aiDir = tmp('ai-');
    writeFileSync(join(aiDir, 'mapping_review.json'), '{"suggestions": "not a list"');
    const out = tmp('out-');
    consolidate({ outDir: out, quiet: true, aiDir });
    expect(issuesOf(out).filter((i) => i.code.startsWith('AI_')).map((i) => i.code)).toEqual(['AI_REVIEW_INVALID']);
    expectNumbersUnchanged(out);
  });

  it('is deterministic with saved reviews', async () => {
    const aiDir = await savedReviews();
    const a = tmp('a-');
    const b = tmp('b-');
    consolidate({ outDir: a, quiet: true, aiDir });
    consolidate({ outDir: b, quiet: true, aiDir });
    for (const f of OUTPUT_FILES) expect(read(b, f)).toBe(read(a, f));
  });
});

describe('--ai-refresh', () => {
  it('runs both reviewers first (mock AI), rewrites the review files, then consolidates', async () => {
    const aiDir = tmp('ai-');
    const out = tmp('out-');
    const ai = new MockAiClient([MAPPING_REPLY, JOURNAL_REPLY], new IssuesLog());
    const res = await consolidateWithAi({ outDir: out, quiet: true, aiDir, aiRefresh: true, aiClient: ai });
    expect(res.exitCode).toBe(0);
    expect(ai.calls.map((c) => c.name)).toEqual(['mapping_review', 'journal_review']);
    expect(JSON.parse(read(aiDir, 'mapping_review.json')).suggestions).toHaveLength(1);
    expect(issuesOf(out).filter((i) => i.code === 'AI_SUGGESTION')).toHaveLength(2);
    expect(issuesOf(out).some((i) => i.code === 'AI_REVIEW_STALE')).toBe(false);
    expectNumbersUnchanged(out);
  });

  it('without --ai-refresh no AI client is ever called', async () => {
    const ai = new MockAiClient([], new IssuesLog());
    await consolidateWithAi({ outDir: tmp('out-'), quiet: true, aiDir: tmp('ai-'), aiRefresh: false, aiClient: ai });
    expect(ai.calls).toHaveLength(0);
  });

  it('parses CLI flags', () => {
    expect(parseArgs(['--out', 'x'])).toEqual({ outDir: 'x', aiRefresh: false });
    expect(parseArgs(['--ai-refresh'])).toEqual({ aiRefresh: true });
  });
});
