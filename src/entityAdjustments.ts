import { Decimal } from 'decimal.js';
import type { Line } from './types.js';
import type { IssuesLog } from './issues.js';
import { loadGroupCoa } from './mapping.js';
import { loadFxRates, convert, availableRateTypes } from './fx.js';
import { parseIntercompany, type IcRow } from './parsers/intercompany.js';

export interface EntityAdjustmentOptions {
  /** Mapped TB + posted journal lines (group codes, txn detail still present). */
  lines: Line[];
  /** Entities to adjust, e.g. ['UK']. */
  entities: string[];
  currencies: Record<string, string>;
  intercompanyPath: string;
  fxPath: string;
  coaPath: string;
  /** YYYY-MM-DD; closing rates must be as of this date. */
  periodEnd: string;
  /** Receiver → group accounts for in-transit invoices, e.g. { UK: { debit: '6300', credit: '2150' } }. */
  inTransitAccounts: Record<string, { debit: string; credit: string }>;
  /** Group account for FX differences (policy 3), e.g. '7300'. */
  fxDifferenceAccount: string;
  /** "ENTITY:localCode" → figure name, e.g. { 'UK:1210': 'sgd_bank_gbp' }. */
  figureNames?: Record<string, string>;
  issues: IssuesLog;
}

export interface Retranslation {
  entity: string;
  localCode: string;
  code: string;
  currency: string;
  txnAmount: Decimal;
  /** Booked value in the entity's functional currency. */
  bookedGbp: Decimal;
  closingGbp: Decimal | null;
  difference: Decimal | null;
  nullReason?: string;
  sources: string[];
}

const uniq = (xs: string[]) => [...new Set(xs)];
const sum = (xs: Decimal[]) => xs.reduce((t, x) => t.plus(x), new Decimal(0));

/**
 * Entity-level adjustments before aggregate():
 * 1. Intercompany invoices in transit (policy 5): receiver records at closing rate.
 * 2. Retranslation of foreign-currency monetary items at closing (policy 3), differences to P&L.
 * Only closing rates are used. A missing rate leaves the booked value and nulls the figure.
 */
export function applyEntityAdjustments(opts: EntityAdjustmentOptions): {
  lines: Line[];
  adjustments: Line[];
  retranslations: Retranslation[];
  figures: Record<string, Decimal | null>;
} {
  const { issues, periodEnd } = opts;
  const rates = loadFxRates(opts.fxPath);
  const coa = loadGroupCoa(opts.coaPath);
  const nameOf = (code: string) => coa.get(code)?.name;
  const adjustments: Line[] = [];

  const rateMissing = (entity: string, from: string, to: string, what: string, sources: string[], account?: string) =>
    issues.blocked({
      code: 'FX_RATE_MISSING',
      message: `No ${from}/${to} closing rate as of ${periodEnd} for ${what}. Opening/average rates are not used.`,
      entity,
      ...(account ? { account } : {}),
      sources,
      details: { from, to, rateType: 'closing', asOf: periodEnd, availableTypes: availableRateTypes(rates, from, to) },
    });

  // ---------- 1. in transit ----------
  const byRef = new Map<string, IcRow[]>();
  for (const r of parseIntercompany(opts.intercompanyPath, issues)) byRef.set(r.docRef, [...(byRef.get(r.docRef) ?? []), r]);

  for (const [docRef, rows] of byRef) {
    const reporters = uniq(rows.map((r) => r.reportingEntity));
    if (reporters.length > 1) {
      const amounts = uniq(rows.map((r) => `${r.docCurrency} ${r.docAmount.toString()}`));
      if (amounts.length > 1) {
        issues.flagged({
          code: 'IC_DOC_MISMATCH',
          message: `${docRef} is recorded by both sides with different document amounts: ${amounts.join(' vs ')}`,
          sources: rows.map((r) => r.source),
          details: { docRef, amounts },
        });
      }
      continue;
    }

    // Recorded by one side only: the receiver has not booked it yet → in transit.
    const sent = rows[0]!;
    const receiver = sent.counterparty;
    const accts = opts.inTransitAccounts[receiver];
    if (!opts.entities.includes(receiver) || !accts) {
      issues.flagged({
        code: 'IC_IN_TRANSIT_UNHANDLED',
        message: `${docRef} recorded by ${sent.reportingEntity} only; no in-transit posting configured for receiver ${receiver}`,
        entity: receiver,
        sources: rows.map((r) => r.source),
        details: { docRef },
      });
      continue;
    }
    const cur = opts.currencies[receiver]!;
    const conv = convert(rates, sent.docAmount, sent.docCurrency, cur, 'closing', periodEnd);
    if (!conv) {
      rateMissing(receiver, sent.docCurrency, cur, `in-transit ${docRef}`, [sent.source]);
      continue;
    }
    const sources = uniq([sent.source, ...conv.sources]);
    const payableLocal = opts.lines.find((l) => l.entity === receiver && l.code === accts.credit && l.txnCurrency === sent.docCurrency)?.localCode;
    adjustments.push({ entity: receiver, code: accts.debit, name: nameOf(accts.debit), currency: cur, amount: conv.value, sources });
    adjustments.push({
      entity: receiver,
      code: accts.credit,
      name: nameOf(accts.credit),
      currency: cur,
      amount: conv.value.neg(),
      ...(sent.docCurrency !== cur ? { txnCurrency: sent.docCurrency, txnAmount: sent.docAmount.neg() } : {}),
      ...(payableLocal ? { localCode: payableLocal } : {}),
      sources,
    });
    issues.assumed({
      code: 'IC_IN_TRANSIT',
      message: `${docRef} (${sent.docCurrency} ${sent.docAmount.toFixed(2)}) recorded by ${sent.reportingEntity} but not by ${receiver}; recorded by ${receiver} at closing rate (policy 5)`,
      entity: receiver,
      sources,
      details: { docRef, sender: sent.reportingEntity, receiver, docCurrency: sent.docCurrency, docAmount: sent.docAmount, posted: conv.value, debit: accts.debit, credit: accts.credit },
    });
  }

  // ---------- 2. retranslation at closing ----------
  const working = [...opts.lines, ...adjustments];
  const retranslations: Retranslation[] = [];

  for (const entity of opts.entities) {
    const cur = opts.currencies[entity]!;
    const groups = new Map<string, Line[]>();
    for (const l of working) {
      if (l.entity !== entity || !l.txnCurrency || l.txnCurrency === cur) continue;
      if (coa.get(l.code)?.statement !== 'BS') {
        issues.flagged({
          code: 'FX_NOT_RETRANSLATED',
          message: `${entity} ${l.localCode ?? l.code} carries ${l.txnCurrency} detail but is not a balance-sheet account; not retranslated`,
          entity,
          account: l.localCode ?? l.code,
          sources: l.sources,
        });
        continue;
      }
      const k = `${l.localCode ?? l.code}\u0000${l.txnCurrency}`;
      groups.set(k, [...(groups.get(k) ?? []), l]);
    }

    for (const group of groups.values()) {
      const first = group[0]!;
      const localCode = first.localCode ?? first.code;
      const ccy = first.txnCurrency!;
      const untracked = working.filter((l) => l.entity === entity && (l.localCode ?? l.code) === localCode && !l.txnCurrency);
      if (untracked.length) {
        issues.flagged({
          code: 'FX_UNTRACKED_POSTING',
          message: `${entity} ${localCode} has postings without ${ccy} detail; their booked value is included but the ${ccy} balance may be incomplete`,
          entity,
          account: localCode,
          sources: untracked.flatMap((l) => l.sources),
        });
      }
      const all = [...group, ...untracked];
      if (all.some((l) => l.amount === null) || group.some((l) => l.txnAmount === undefined)) {
        issues.blocked({ code: 'FX_INPUT_MISSING', message: `${entity} ${localCode}: booked or ${ccy} amount missing; not retranslated`, entity, account: localCode, sources: all.flatMap((l) => l.sources) });
        continue;
      }
      const booked = sum(all.map((l) => l.amount!));
      const txn = sum(group.map((l) => l.txnAmount!));
      const conv = convert(rates, txn, ccy, cur, 'closing', periodEnd);
      const sources = uniq([...all.flatMap((l) => l.sources), ...(conv?.sources ?? [])]);
      const base = { entity, localCode, code: first.code, currency: ccy, txnAmount: txn, bookedGbp: booked, sources };

      if (!conv) {
        const nullReason = `No ${ccy}/${cur} closing rate as of ${periodEnd}; booked value kept`;
        retranslations.push({ ...base, closingGbp: null, difference: null, nullReason });
        rateMissing(entity, ccy, cur, `${entity} ${localCode}`, sources, localCode);
        issues.assumed({
          code: 'FX_DIFF_EXCLUDED',
          message: `${entity} ${localCode} (${ccy} ${txn.toFixed(2)}) kept at booked ${cur} ${booked.toFixed(2)}; its exchange difference is excluded from profit`,
          entity,
          account: localCode,
          sources,
          details: { currency: ccy, txnAmount: txn, booked },
        });
        continue;
      }

      const difference = conv.value.minus(booked);
      retranslations.push({ ...base, closingGbp: conv.value, difference });
      if (difference.isZero()) continue;
      adjustments.push({ entity, code: first.code, name: nameOf(first.code), localCode, currency: cur, amount: difference, sources });
      adjustments.push({ entity, code: opts.fxDifferenceAccount, name: nameOf(opts.fxDifferenceAccount), currency: cur, amount: difference.neg(), sources });
    }
  }

  const figures: Record<string, Decimal | null> = {};
  for (const [key, name] of Object.entries(opts.figureNames ?? {})) {
    const r = retranslations.find((x) => `${x.entity}:${x.localCode}` === key);
    figures[name] = r ? r.closingGbp : null;
  }

  return { lines: [...opts.lines, ...adjustments], adjustments, retranslations, figures };
}
