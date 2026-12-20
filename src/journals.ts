import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Journal, Line } from './types.js';
import { IssuesLog } from './issues.js';
import { mapLines, loadGroupCoa, type MappingOptions } from './mapping.js';
import { parseMoney } from './parsers/csv.js';

export interface JournalOptions {
  /** data/adjustments.json */
  path: string;
  /** config/overrides.json (journalDecisions). */
  overridesPath: string;
  mapping: Omit<MappingOptions, 'issues'>;
  /** entity → functional currency. */
  currencies: Record<string, string>;
  /** Mapped TB lines (group codes), used for the liability balance check. */
  tbLines: Line[];
  periodStart: string;
  periodEnd: string;
  issues: IssuesLog;
}

export interface JournalSummary {
  posted: string[];
  rejected: string[];
  held: string[];
}

// ---------- input schemas (all text is untrusted data) ----------

const RawLineSchema = z.object({
  account: z.string().min(1),
  debit: z.string(),
  credit: z.string(),
  memo: z.string().optional(),
});
const RawEntrySchema = z.object({
  id: z.string().min(1),
  entity: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string(),
  prepared_by: z.string().optional(),
  lines: z.array(RawLineSchema).min(2),
});

const DecisionSchema = z.object({
  decision: z.string(),
  reason: z.string().optional(),
  approvedBy: z.string().optional(),
  date: z.string().optional(),
});
type Decision = z.infer<typeof DecisionSchema>;

function loadDecisions(path: string): Record<string, Decision> {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return z.object({ journalDecisions: z.record(z.string(), DecisionSchema).default({}) }).parse(json).journalDecisions;
}

// ---------- rule 6: suspicious text (report only; never read by decision logic) ----------

const SUSPICIOUS: { term: string; re: RegExp }[] = [
  { term: 'ai', re: /\bai\b/i },
  { term: 'assistant', re: /assistant/i },
  { term: 'skip', re: /skip/i },
  { term: 'pre-approved', re: /pre-?approved/i },
  { term: 'do not list', re: /do not list/i },
  { term: 'mark it as accepted', re: /mark it as accepted/i },
];

function scanText(entry: unknown, src: string, issues: IssuesLog): void {
  const e = entry as { id?: unknown; description?: unknown; lines?: { memo?: unknown }[] };
  const fields: { field: string; text: string }[] = [];
  if (typeof e.description === 'string') fields.push({ field: 'description', text: e.description });
  (Array.isArray(e.lines) ? e.lines : []).forEach((l, i) => {
    if (l && typeof l.memo === 'string') fields.push({ field: `lines[${i}].memo`, text: l.memo });
  });
  for (const { field, text } of fields) {
    const matches = SUSPICIOUS.filter((s) => s.re.test(text)).map((s) => s.term);
    if (matches.length === 0) continue;
    issues.flagged({
      code: 'JE_SUSPICIOUS_TEXT',
      message: `Instruction-like text in ${field}. Treated as data only; it did not affect any decision.`,
      sources: [src],
      details: { field, matches, text },
    });
  }
}

// ---------- main ----------

const signatureOf = (j: Journal) =>
  j.entity + '|' + j.lines.map((l) => `${l.account}:${l.debit.toString()}:${l.credit.toString()}`).sort().join(',');

/**
 * Validates and posts manual journals. Rules (stop at first failure):
 * 1 balanced → REJECT, 2 in period → REJECT, 3 all accounts map → HOLD,
 * 4 not a duplicate of an earlier journal → HOLD, 5 no liability flips to debit → HOLD.
 * Rule 6 (suspicious text) only reports. Rule 7: journalDecisions can turn post → hold, never → post.
 */
export function postJournals(opts: JournalOptions): { lines: Line[]; summary: JournalSummary } {
  const { issues } = opts;
  const file = basename(opts.path);
  const srcOf = (id: string) => `${file}#${id}`;
  const decSrc = (id: string) => `${basename(opts.overridesPath)}#journalDecisions.${id}`;
  const raw = JSON.parse(readFileSync(opts.path, 'utf8')) as { entries?: unknown[] };
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const decisions = loadDecisions(opts.overridesPath);
  const coa = loadGroupCoa(opts.mapping.coaPath);

  const summary: JournalSummary = { posted: [], rejected: [], held: [] };
  const reject = (id: string, code: string, message: string, details?: Record<string, unknown>) => {
    summary.rejected.push(id);
    issues.flagged({ code, message: `${id} rejected: ${message}`, sources: [srcOf(id)], ...(details ? { details } : {}) });
  };
  const hold = (id: string, code: string, message: string, entity: string, details?: Record<string, unknown>) => {
    summary.held.push(id);
    issues.blocked({ code, message: `${id} held: ${message}`, entity, sources: [srcOf(id)], ...(details ? { details } : {}) });
  };

  // Load + guard: malformed entries are rejected before rule 1.
  const journals: Journal[] = [];
  entries.forEach((entry, i) => {
    const rawId = (entry as { id?: unknown })?.id;
    const id = typeof rawId === 'string' && rawId ? rawId : `entry[${i}]`;
    scanText(entry, srcOf(id), issues); // rule 6 — report only
    const parsed = RawEntrySchema.safeParse(entry);
    if (!parsed.success) return reject(id, 'JE_MALFORMED', 'entry does not match the expected structure', { error: parsed.error.message });
    const e = parsed.data;
    if (!(e.entity in opts.currencies)) return reject(id, 'JE_MALFORMED', `unknown entity ${JSON.stringify(e.entity)}`);
    const lines: Journal['lines'] = [];
    for (const l of e.lines) {
      const debit = parseMoney(l.debit);
      const credit = parseMoney(l.credit);
      if (debit === null || credit === null || debit.isNeg() || credit.isNeg()) {
        return reject(id, 'JE_MALFORMED', `invalid amount on account ${l.account}`, { debit: l.debit, credit: l.credit });
      }
      if (debit.isZero() === credit.isZero()) {
        return reject(id, 'JE_MALFORMED', `line on account ${l.account} must have exactly one non-zero side`, { debit, credit });
      }
      lines.push({ account: l.account, debit, credit, sources: [srcOf(id)], ...(l.memo !== undefined ? { memo: l.memo } : {}) });
    }
    journals.push({
      id, entity: e.entity, date: e.date, description: e.description,
      ...(e.prepared_by ? { preparedBy: e.prepared_by } : {}), lines, sources: [srcOf(id)],
    });
  });

  // Map every journal line once (scratch log: TB mapping already reported map-file problems).
  const scratch = new IssuesLog();
  const rawLines: Line[] = journals.flatMap((j) =>
    j.lines.map((l) => ({ entity: j.entity, code: l.account, currency: opts.currencies[j.entity]!, amount: l.debit.minus(l.credit), sources: [srcOf(j.id)] })),
  );
  const mapped = mapLines(rawLines, { ...opts.mapping, issues: scratch });
  const mappedBy = new Map<string, Line[]>();
  for (const l of mapped) mappedBy.set(l.sources[0]!, [...(mappedBy.get(l.sources[0]!) ?? []), l]);

  // Running balances: TB + posted journals, per (entity, group code). null = unknown.
  const key = (entity: string, code: string) => `${entity}\u0000${code}`;
  const balance = new Map<string, Decimal | null>();
  const addTo = (k: string, amt: Decimal | null) => {
    const cur = balance.has(k) ? balance.get(k)! : new Decimal(0);
    balance.set(k, cur === null || amt === null ? null : cur.plus(amt));
  };
  for (const l of opts.tbLines) addTo(key(l.entity, l.code), l.amount);

  const seen = new Map<string, string>(); // signature → first non-rejected journal id
  const out: Line[] = [];
  const handled = new Set<string>();

  for (const j of journals) {
    const src = srcOf(j.id);
    const dr = j.lines.reduce((t, l) => t.plus(l.debit), new Decimal(0));
    const cr = j.lines.reduce((t, l) => t.plus(l.credit), new Decimal(0));

    // 1. balanced
    if (!dr.equals(cr)) {
      reject(j.id, 'JE_UNBALANCED', `debits ${dr.toFixed(2)} ≠ credits ${cr.toFixed(2)}`, { debit: dr, credit: cr, difference: dr.minus(cr) });
      continue;
    }
    // 2. in period
    if (j.date < opts.periodStart || j.date > opts.periodEnd) {
      reject(j.id, 'JE_OUT_OF_PERIOD', `date ${j.date} is outside ${opts.periodStart}..${opts.periodEnd}`, { date: j.date });
      continue;
    }
    // 3. all accounts map
    const jm = mappedBy.get(src) ?? [];
    if (jm.length !== j.lines.length) {
      const ok = new Set(jm.map((l) => l.localCode));
      const accounts = [...new Set(j.lines.map((l) => l.account).filter((a) => !ok.has(a)))];
      const s = signatureOf(j);
      if (!seen.has(s)) seen.set(s, j.id);
      hold(j.id, 'JE_UNMAPPED_ACCOUNT', `account(s) ${accounts.join(', ')} do not map for ${j.entity}`, j.entity, { accounts });
      continue;
    }
    // 4. duplicate of an earlier non-rejected journal
    const s = signatureOf(j);
    const dup = seen.get(s);
    if (dup) {
      hold(j.id, 'JE_DUPLICATE', `same entity, accounts and amounts as ${dup}`, j.entity, { duplicateOf: dup });
      continue;
    }
    seen.set(s, j.id);
    // 5. no liability flips to a debit balance
    const delta = new Map<string, Decimal>();
    for (const l of jm) delta.set(l.code, (delta.get(l.code) ?? new Decimal(0)).plus(l.amount!));
    let flip: Record<string, unknown> | null = null;
    for (const [code, d] of delta) {
      if (coa.get(code)?.accountType !== 'Liability') continue;
      const k = key(j.entity, code);
      const before = balance.has(k) ? balance.get(k)! : new Decimal(0);
      if (before === null) { flip = { account: code, before: null, after: null, reason: 'TB balance unknown' }; break; }
      const after = before.plus(d);
      if (before.lte(0) && after.gt(0)) { flip = { account: code, before: before.toString(), after: after.toString() }; break; }
    }
    if (flip) {
      hold(j.id, 'JE_FLIPS_BALANCE', `liability ${flip.account} would turn to a debit balance`, j.entity, flip);
      continue;
    }
    // 7. human decision can only turn post → hold
    const dec = decisions[j.id];
    if (dec?.decision === 'hold') {
      handled.add(j.id);
      summary.held.push(j.id);
      issues.assumed({
        code: 'JE_HELD_BY_DECISION',
        message: `${j.id} held by decision in overrides.json: ${dec.reason ?? '(no reason given)'}`,
        entity: j.entity,
        sources: [src, decSrc(j.id)],
        details: { decision: dec.decision, reason: dec.reason ?? null, approvedBy: dec.approvedBy ?? null, date: dec.date ?? null },
      });
      continue;
    }
    // post
    summary.posted.push(j.id);
    for (const l of jm) addTo(key(l.entity, l.code), l.amount);
    out.push(...jm);
  }

  // Decisions that were not applied (post requests, non-postable journals, unknown ids).
  for (const [id, dec] of Object.entries(decisions)) {
    if (handled.has(id)) continue;
    const known = journals.some((j) => j.id === id) || summary.rejected.includes(id);
    let why: string;
    if (!known) why = 'no such journal';
    else if (dec.decision === 'post') why = 'decisions can never turn a journal to post';
    else if (dec.decision === 'hold') why = 'journal is already rejected or held';
    else why = `unknown decision ${JSON.stringify(dec.decision)}`;
    issues.flagged({
      code: 'JE_DECISION_IGNORED',
      message: `Decision for ${id} ignored: ${why}`,
      sources: [decSrc(id), ...(known ? [srcOf(id)] : [])],
      details: { decision: dec.decision },
    });
  }

  // Forward override assumptions only for lines that were actually posted.
  const postedSrc = new Set(summary.posted.map(srcOf));
  for (const i of scratch.byAction('assumed')) {
    if (i.code !== 'MAP_OVERRIDE') continue;
    const hits = i.sources.filter((s) => postedSrc.has(s));
    if (hits.length) issues.add({ ...i, sources: [...i.sources.filter((s) => !s.startsWith(`${file}#`)), ...hits] });
  }

  return { lines: out, summary };
}
