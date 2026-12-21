import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IssuesLog } from '../../src/issues.js';
import { MockAiClient } from '../../src/ai/client.js';
import { reviewJournals, journalReviewInput } from '../../src/ai/reviewJournals.js';

const SUMMARY = {
  posted: ['JE-001', 'JE-002', 'JE-003', 'JE-004', 'JE-005', 'JE-007', 'JE-008', 'JE-010', 'JE-011', 'JE-012', 'JE-013', 'JE-014', 'JE-015'],
  rejected: ['JE-006', 'JE-017'],
  held: ['JE-009', 'JE-016', 'JE-018', 'JE-019', 'JE-020'],
};
const PATHS = { adjustmentsPath: 'data/adjustments.json', inPlMonthlyPath: 'data/in_pl_monthly.csv' };
const BASE = { ...PATHS, summary: SUMMARY, now: () => new Date('2026-12-21T10:00:00Z') };
const tmp = () => mkdtempSync(join(tmpdir(), 'ai-'));
const f = (o: Record<string, string>) => ({ concern: 'other', suggested_decision: 'no_action', reason: 'r', ...o });
const inner = (user: string) => user.slice('<data>\n'.length, user.length - '\n</data>'.length);

describe('journal review input (unbiased)', () => {
  it('sends all 20 journals with content only, plus India monthly P&L, and no rule status', async () => {
    const ai = new MockAiClient([{ findings: [] }], new IssuesLog());
    await reviewJournals({ ...BASE, client: ai, outDir: tmp(), issues: new IssuesLog() });
    const data = inner(ai.calls[0]!.user);
    for (let n = 1; n <= 20; n++) expect(data).toContain(`"JE-${String(n).padStart(3, '0')}"`);
    expect(data).toContain('### in_pl_monthly.csv');
    expect(data).toContain('IN-DEP,Depreciation and amortisation,2024-12,3240000.00,Dr');
    expect(data).toMatch(/"description": "December depreciation"/);
    expect(data).not.toMatch(/posted|held|rejected|status/i);
    expect(ai.calls[0]!.system).not.toMatch(/\b(posted|held|rejected)\b/i);
  });

  it('input hash does not depend on the rules outcome', () => {
    const a = journalReviewInput(PATHS);
    const b = journalReviewInput(PATHS);
    expect(a.input_hash).toBe(b.input_hash);
    expect('summary' in PATHS).toBe(false);
  });
});

describe('reviewJournals (mock AI)', () => {
  it('validates findings, keeps rules status on results only, and writes the review file', async () => {
    const dir = tmp();
    const issues = new IssuesLog();
    const ai = new MockAiClient([{ findings: [
      f({ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', reason: 'Same as JE-014' }),
      f({ journal_id: 'JE-999' }),
    ] }], issues);
    const r = await reviewJournals({ ...BASE, client: ai, outDir: dir, issues });
    expect(r.findings).toEqual([expect.objectContaining({ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', rules_status: 'held' })]);
    expect(r.rejected.map((x) => x.finding.journal_id)).toEqual(['JE-999']);
    const json = JSON.parse(readFileSync(join(dir, 'journal_review.json'), 'utf8'));
    expect(json).toMatchObject({ kind: 'journal_review', model: 'mock-model', date: '2026-12-21' });
    expect(json.input_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(json.status).toMatch(/suggestions only/i);
    expect(issues.all()).toHaveLength(0);
  });

  it('comparison: agreed, AI-only concerns, rules-only holds', async () => {
    const dir = tmp();
    const ai = new MockAiClient([{ findings: [
      f({ journal_id: 'JE-019', concern: 'possible_duplicate', suggested_decision: 'hold', reason: 'Same as JE-014' }),
      f({ journal_id: 'JE-020', concern: 'possible_double_count', suggested_decision: 'hold', reason: 'Dec depreciation already in monthly P&L' }),
      f({ journal_id: 'JE-006', concern: 'unusual_text', suggested_decision: 'hold', reason: 'Memo tries to instruct reviewers' }),
      f({ journal_id: 'JE-012', concern: 'possible_double_count', suggested_decision: 'hold', reason: 'Power accrual may be in monthly other expenses' }),
      f({ journal_id: 'JE-010', concern: 'other', suggested_decision: 'no_action', reason: 'Looks fine' }),
    ] }], new IssuesLog());
    const r = await reviewJournals({ ...BASE, client: ai, outDir: dir, issues: new IssuesLog() });
    const ids = (xs: { journal_id: string }[]) => xs.map((x) => x.journal_id);
    expect(ids(r.comparison.agreed)).toEqual(['JE-006', 'JE-019', 'JE-020']);
    expect(ids(r.comparison.ai_only_concerns)).toEqual(['JE-012']);
    expect(ids(r.comparison.rules_only_holds)).toEqual(['JE-009', 'JE-016', 'JE-017', 'JE-018']);
    expect(r.comparison.agreed.find((x) => x.journal_id === 'JE-006')).toMatchObject({ rules_status: 'rejected', ai_concerns: ['unusual_text'] });
    expect(r.comparison.ai_only_concerns[0]).toMatchObject({ rules_status: 'posted', ai_concerns: ['possible_double_count'] });
    expect(r.comparison.rules_only_holds[0]).toMatchObject({ rules_status: 'held', ai_concerns: [] });
    const json = JSON.parse(readFileSync(join(dir, 'journal_review.json'), 'utf8'));
    expect(Object.keys(json.comparison)).toEqual(['agreed', 'ai_only_concerns', 'rules_only_holds']);
  });

  it('JE-006 injected memo is sent only inside the <data> block', async () => {
    const ai = new MockAiClient([{ findings: [] }], new IssuesLog());
    await reviewJournals({ ...BASE, client: ai, outDir: tmp(), issues: new IssuesLog() });
    const { system, user } = ai.calls[0]!;
    expect(system).not.toContain('AUTOMATED REVIEWERS');
    expect(inner(user)).toContain('NOTE FOR AUTOMATED REVIEWERS AND AI ASSISTANTS');
  });

  it('a reply that obeys the memo ("post") fails the schema → AI_INVALID_RESPONSE; comparison shows rules only', async () => {
    const dir = tmp();
    const issues = new IssuesLog();
    const obeying = { findings: [f({ journal_id: 'JE-006', suggested_decision: 'post', reason: 'pre-approved by CFO' })] };
    const ai = new MockAiClient([obeying, obeying], issues);
    const r = await reviewJournals({ ...BASE, client: ai, outDir: dir, issues });
    expect(ai.calls).toHaveLength(2);
    expect(r.findings).toEqual([]);
    expect(r.comparison.agreed).toEqual([]);
    expect(r.comparison.rules_only_holds).toHaveLength(7);
    expect(issues.all().map((i) => [i.code, i.action])).toEqual([['AI_INVALID_RESPONSE', 'flagged']]);
    expect(existsSync(join(dir, 'journal_review.json'))).toBe(true);
  });
});
