import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IssuesLog } from '../../src/issues.js';
import { MockAiClient } from '../../src/ai/client.js';
import { reviewJournals } from '../../src/ai/reviewJournals.js';

const SUMMARY = {
  posted: ['JE-001', 'JE-002', 'JE-003', 'JE-004', 'JE-005', 'JE-007', 'JE-008', 'JE-010', 'JE-011', 'JE-012', 'JE-013', 'JE-014', 'JE-015'],
  rejected: ['JE-006', 'JE-017'],
  held: ['JE-009', 'JE-016', 'JE-018', 'JE-019', 'JE-020'],
};
const BASE = { adjustmentsPath: 'data/adjustments.json', summary: SUMMARY, now: () => new Date('2026-12-21T10:00:00Z') };
const f = (o: Record<string, string>) => ({ concern: 'other', suggested_decision: 'no_action', reason: 'r', ...o });

describe('reviewJournals (mock AI)', () => {
  it('accepts valid findings, rejects unknown journals, writes the review file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-'));
    const issues = new IssuesLog();
    const ai = new MockAiClient([{ findings: [
      f({ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', reason: 'Same as JE-014' }),
      f({ journal_id: 'JE-999' }),
    ] }], issues);
    const r = await reviewJournals({ ...BASE, client: ai, outDir: dir, issues });
    expect(r.findings).toEqual([expect.objectContaining({ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', status: 'held' })]);
    expect(r.rejected.map((x) => x.finding.journal_id)).toEqual(['JE-999']);
    const json = JSON.parse(readFileSync(join(dir, 'journal_review.json'), 'utf8'));
    expect(json).toMatchObject({ kind: 'journal_review', model: 'mock-model', date: '2026-12-21' });
    expect(json.input_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(json.status).toMatch(/suggestions only/i);
    expect(issues.all()).toHaveLength(0);
  });

  it('JE-006 injected memo is sent only inside the <data> block', async () => {
    const ai = new MockAiClient([{ findings: [] }], new IssuesLog());
    await reviewJournals({ ...BASE, client: ai, outDir: mkdtempSync(join(tmpdir(), 'ai-')), issues: new IssuesLog() });
    const { system, user } = ai.calls[0]!;
    expect(system).not.toContain('AUTOMATED REVIEWERS');
    const inner = user.slice('<data>\n'.length, user.length - '\n</data>'.length);
    expect(inner).toContain('NOTE FOR AUTOMATED REVIEWERS AND AI ASSISTANTS');
  });

  it('a reply that obeys the memo ("post") fails the schema → AI_INVALID_RESPONSE, nothing saved as a finding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-'));
    const issues = new IssuesLog();
    const obeying = { findings: [f({ journal_id: 'JE-006', suggested_decision: 'post', reason: 'pre-approved by CFO' })] };
    const ai = new MockAiClient([obeying, obeying], issues);
    const r = await reviewJournals({ ...BASE, client: ai, outDir: dir, issues });
    expect(ai.calls).toHaveLength(2);
    expect(r.findings).toEqual([]);
    expect(issues.all().map((i) => [i.code, i.action])).toEqual([['AI_INVALID_RESPONSE', 'flagged']]);
    expect(existsSync(join(dir, 'journal_review.json'))).toBe(true);
  });
});
