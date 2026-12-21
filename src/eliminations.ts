import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import type { IssuesLog } from './issues.js';
import type { Figure } from './acquisition.js';

export interface EliminationEntry {
  id: string;
  reason: string;
  /** Every source row this entry eliminates or relies on. */
  sources: string[];
  /** Balanced GBP lines (entity 'ELIM'). */
  lines: Line[];
}

export interface EliminationOptions {
  /** translateLines(...).translated for all entities (GBP). */
  translated: Line[];
  /** translateLines(...).equity for all entities (local currency). */
  equity: Line[];
  /** computeAcquisition(...).figures. */
  acquisition: Record<string, Figure>;
  /** Investment account → subsidiary, e.g. { '1600': 'UK', '1610': 'IN' }. */
  investments: Record<string, string>;
  /** Subsidiary that gets goodwill and NCI from the acquisition figures. */
  acquiredEntity: string;
  /** Clearing account replaced by the equity rollforward (Part B). */
  clearingAccount?: string;
  issues: IssuesLog;
}

const ELIM = 'ELIM';
const GBP = 'GBP';
const uniq = (xs: string[]) => [...new Set(xs)];
const sum = (ls: Line[]) => ls.reduce((t, l) => t.plus(l.amount!), new Decimal(0));
const isEquity = (l: Line) => l.code.startsWith('3');

function line(code: string, amount: Decimal, sources: string[]): Line {
  return { entity: ELIM, code, currency: GBP, amount, sources: uniq(sources) };
}

/**
 * Consolidation eliminations on translated (GBP) lines:
 * E1/E2 investments vs subsidiary equity (residual to the clearing account; E2 adds goodwill at
 * closing and NCI at acquisition), E3 IC receivable vs payable (never plugged), E4 IC fees with
 * the remaining difference to 7300 (policy 5). All entity 3xxx lines are removed: group equity
 * comes from the rollforward.
 */
export function buildEliminations(opts: EliminationOptions): { lines: Line[]; entries: EliminationEntry[]; removedEquity: Line[] } {
  const { issues } = opts;
  const clearing = opts.clearingAccount ?? '3999';
  const removedEquity = [...opts.equity.filter(isEquity), ...opts.translated.filter(isEquity)];
  const base = opts.translated.filter((l) => !isEquity(l));
  const entries: EliminationEntry[] = [];

  const by = (code: string) => base.filter((l) => l.code === code);
  const missing = (entry: string, what: string, sources: string[]) =>
    issues.blocked({ code: 'ELIM_INPUT_MISSING', message: `${entry} not posted: ${what}`, sources: sources.length ? sources : ['eliminations'] });
  const hasNull = (ls: Line[]) => ls.some((l) => l.amount === null);

  const add = (id: string, reason: string, lines: Line[], extraSources: string[] = []) => {
    const total = sum(lines);
    if (!total.isZero()) throw new Error(`Elimination ${id} does not balance (${total.toString()})`);
    entries.push({ id, reason, lines, sources: uniq([...lines.flatMap((l) => l.sources), ...extraSources]) });
  };

  // ---------- E1 / E2: investments vs subsidiary equity ----------
  let n = 0;
  for (const [account, sub] of Object.entries(opts.investments)) {
    const id = `E${++n}`;
    const inv = by(account);
    const subEquity = removedEquity.filter((l) => l.entity === sub);
    const eqSources = subEquity.flatMap((l) => l.sources);
    if (inv.length === 0 || hasNull(inv)) {
      missing(id, `no usable investment balance on ${account}`, inv.flatMap((l) => l.sources));
      continue;
    }
    const invTotal = sum(inv);
    const lines: Line[] = [line(account, invTotal.neg(), inv.flatMap((l) => l.sources))];
    let reason = `Remove investment ${account} in ${sub} (GBP ${invTotal.toFixed(2)}) against ${sub} equity; ${sub} equity lines removed and replaced by the group equity rollforward via ${clearing}`;

    if (sub === opts.acquiredEntity) {
      const gw = opts.acquisition.goodwill_gbp_closing;
      const nci = opts.acquisition.nci_acquisition_gbp;
      if (!gw || gw.value === null || !nci || nci.value === null) {
        missing(id, 'goodwill at closing or NCI at acquisition is missing from acquisition figures', [...(gw?.sources ?? []), ...(nci?.sources ?? [])]);
        continue;
      }
      lines.push(line('1700', gw.value, gw.sources));
      lines.push(line('3400', nci.value.neg(), nci.sources));
      reason = `Remove investment ${account} in ${sub} (GBP ${invTotal.toFixed(2)}) against ${sub} equity at acquisition; recognise goodwill at closing (GBP ${gw.value.toFixed(2)}) and NCI at acquisition (GBP ${nci.value.toFixed(2)}); residual to ${clearing} for the equity rollforward`;
    }
    const residual = sum(lines).neg();
    lines.push(line(clearing, residual, [...lines.flatMap((l) => l.sources), ...eqSources]));
    add(id, reason, lines, eqSources);
  }

  // ---------- E3: IC receivable vs payable ----------
  const rec = by('1250');
  const pay = by('2150');
  if (rec.length || pay.length) {
    const recSrc = rec.flatMap((l) => l.sources);
    const paySrc = pay.flatMap((l) => l.sources);
    if (hasNull(rec) || hasNull(pay)) missing('E3', 'an intercompany balance has no amount', [...recSrc, ...paySrc]);
    else {
      const r = sum(rec);
      const p = sum(pay);
      const diff = r.plus(p);
      if (!diff.isZero()) {
        issues.blocked({
          code: 'IC_ELIM_DIFFERENCE',
          message: `Intercompany receivable ${r.toFixed(2)} and payable ${p.toFixed(2)} do not net to 0 after translation (difference ${diff.toFixed(2)}); not eliminated, not plugged`,
          sources: [...recSrc, ...paySrc],
          details: { receivable: r, payable: p, difference: diff },
        });
      } else {
        add('E3', `Eliminate intercompany receivable 1250 (GBP ${r.toFixed(2)}) against payable 2150`, [line('2150', p.neg(), paySrc), line('1250', r.neg(), recSrc)]);
      }
    }
  }

  // ---------- E4: IC fee income vs expense ----------
  const inc = by('4200');
  const exp = by('6300');
  if (inc.length || exp.length) {
    const incSrc = inc.flatMap((l) => l.sources);
    const expSrc = exp.flatMap((l) => l.sources);
    if (!inc.length || !exp.length || hasNull(inc) || hasNull(exp)) {
      missing('E4', 'intercompany fee income 4200 or expense 6300 is missing', [...incSrc, ...expSrc]);
    } else {
      const i = sum(inc);
      const e = sum(exp);
      const lines = [line('4200', i.neg(), incSrc), line('6300', e.neg(), expSrc)];
      const remainder = i.plus(e);
      if (!remainder.isZero()) lines.push(line('7300', remainder, [...incSrc, ...expSrc]));
      add('E4', `Eliminate intercompany fee income 4200 (GBP ${i.neg().toFixed(2)}) against expense 6300 (GBP ${e.toFixed(2)}); exchange difference ${remainder.neg().toFixed(2)} to 7300 (policy 5)`, lines);
    }
  }

  return { lines: [...base, ...entries.flatMap((x) => x.lines)], entries, removedEquity };
}

// ---------- CSV ----------

const DATA_DIR = resolve(process.cwd(), 'data');
const csvField = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** eliminations.csv content: entry_id, account, amount (2 dp), sources, reason. */
export function eliminationsCsv(entries: EliminationEntry[], removedEquity: Line[]): string {
  const rows = [['entry_id', 'account', 'amount', 'sources', 'reason'].join(',')];
  for (const e of entries) {
    for (const l of e.lines) rows.push([e.id, l.code, l.amount!.toFixed(2), csvField(l.sources.join('; ')), csvField(e.reason)].join(','));
  }
  for (const l of removedEquity) {
    const amt = l.amount === null ? 'unknown' : `${l.currency} ${l.amount.toFixed(2)}`;
    rows.push(['EQ', l.code, '', csvField(l.sources.join('; ')), csvField(`${l.entity} equity ${l.code} (${amt}) excluded; group equity comes from the rollforward`)].join(','));
  }
  return rows.join('\n') + '\n';
}

/** Writes output/eliminations.csv. */
export function writeEliminationsCsv(entries: EliminationEntry[], removedEquity: Line[], path = 'output/eliminations.csv'): string {
  const target = resolve(path);
  const rel = relative(DATA_DIR, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error(`Refusing to write into data/: ${target}`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, eliminationsCsv(entries, removedEquity), 'utf8');
  return target;
}
