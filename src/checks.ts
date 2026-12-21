import { Decimal } from 'decimal.js';
import type { PipelineResult } from './pipeline.js';

export interface CheckFailure {
  check: number;
  message: string;
  sources: string[];
}

const ZERO = new Decimal(0);
const ELIMINATED = ['1250', '2150', '4200', '6300', '1600', '1610'];
const CLEARING = '3999';

/**
 * The 7 control checks. Pure: reads the pipeline result, logs nothing, and returns EVERY failure
 * (an empty list means the run may write its outputs).
 */
export function runChecks(r: PipelineResult): CheckFailure[] {
  const failures: CheckFailure[] = [];
  const fail = (check: number, message: string, sources: string[] = []) => failures.push({ check, message, sources });
  const tolerance = new Decimal(r.config.tolerance);
  const st = r.statements;
  const noStatements = `statements were not built: ${r.statementsError ?? 'unknown error'}`;

  // 1. Each entity TB sums to 0 after journals and entity adjustments.
  for (const entity of Object.keys(r.currencies)) {
    const ls = r.adjusted.lines.filter((l) => l.entity === entity);
    const nulls = ls.filter((l) => l.amount === null);
    if (nulls.length) {
      fail(1, `${entity} TB has ${nulls.length} line(s) with no amount`, nulls.flatMap((l) => l.sources));
      continue;
    }
    const total = ls.reduce((t, l) => t.plus(l.amount!), ZERO);
    if (!total.isZero()) fail(1, `${entity} TB sums to ${total.toString()} ${r.currencies[entity]}, not 0`);
  }

  // 2. Consolidated TB sums to 0 within tolerance; any difference is explained by an issue.
  if (!st) fail(2, `Consolidated TB not available: ${noStatements}`);
  else if (r.consolidatedTb.some((x) => x.amount === null)) fail(2, 'Consolidated TB has rows with no amount', r.consolidatedTb.filter((x) => x.amount === null).flatMap((x) => x.sources));
  else {
    const total = r.consolidatedTb.reduce((t, x) => t.plus(x.amount!), ZERO);
    if (total.abs().gt(tolerance)) fail(2, `Consolidated TB sums to ${total.toString()} (tolerance ${tolerance.toString()})`);
    else if (!total.isZero() && !r.issues.all().some((i) => i.code === 'ROUNDING_OPENING_EQUITY' || i.code === 'TB_ROUNDING_DIFFERENCE')) {
      fail(2, `Consolidated TB difference ${total.toString()} is not explained by any issue`);
    }
  }

  if (!st) {
    fail(3, `Balance sheet not available: ${noStatements}`);
    fail(4, `Equity not available: ${noStatements}`);
  } else {
    // 3. Total assets = total liabilities + total equity.
    const sec = (s: string) => st.balanceSheet.filter((x) => x.section === s).reduce((t, x) => t.plus(x.amount), ZERO);
    const assets = sec('Assets');
    const liabilitiesPlusEquity = sec('Liabilities').plus(sec('Equity'));
    if (assets.minus(liabilitiesPlusEquity).abs().gt(tolerance)) {
      fail(3, `Total assets ${assets.toFixed(2)} ≠ liabilities + equity ${liabilitiesPlusEquity.toFixed(2)}`);
    }

    // 4. Balance-sheet equity = rollforward equity.
    for (const [code, closing] of Object.entries(st.closingEquity)) {
      const row = st.balanceSheet.find((x) => x.section === 'Equity' && x.account === code);
      if (!row || !row.amount.equals(closing)) fail(4, `Balance-sheet equity ${code} (${row?.amount.toString() ?? 'missing'}) ≠ rollforward closing ${closing.toString()}`, row?.sources ?? []);
    }
    const netAssets = st.balanceSheet.find((x) => x.name === 'Net assets')?.amount;
    const totalEquity = Object.values(st.closingEquity).reduce((t, d) => t.plus(d), ZERO);
    if (!netAssets) fail(4, 'Balance sheet has no net assets total');
    else {
      const diff = netAssets.minus(totalEquity);
      if (diff.abs().gt(tolerance)) fail(4, `Net assets ${netAssets.toFixed(2)} ≠ rollforward equity ${totalEquity.toFixed(2)}`);
      else if (!diff.isZero() && !r.issues.all().some((i) => i.code === 'ROUNDING_OPENING_EQUITY')) {
        fail(4, `Net assets differ from rollforward equity by ${diff.toString()} without a ROUNDING_OPENING_EQUITY explanation`);
      }
    }
  }
  if (r.statementsError) fail(4, r.statementsError);

  // 5. Eliminated accounts are zero; the clearing account is gone.
  for (const code of ELIMINATED) {
    const ls = r.eliminations.lines.filter((l) => l.code === code);
    const total = ls.some((l) => l.amount === null) ? null : ls.reduce((t, l) => t.plus(l.amount!), ZERO);
    if (total === null || !total.isZero()) fail(5, `Account ${code} is ${total?.toString() ?? 'unknown'} after eliminations, not 0`, ls.flatMap((l) => l.sources));
  }
  if (st) {
    const inFinal = st.finalTb.filter((l) => l.code === CLEARING);
    if (inFinal.length) fail(5, `Clearing account ${CLEARING} appears in the final TB`, inFinal.flatMap((l) => l.sources));
    if ([...st.balanceSheet, ...st.profitAndLoss].some((x) => x.account === CLEARING)) fail(5, `Clearing account ${CLEARING} appears in a statement`);
  }
  if (r.consolidatedTb.some((x) => x.account === CLEARING)) fail(5, `Clearing account ${CLEARING} appears in the consolidated TB`);

  // 6. Rollforward NCI = nci_closing_gbp from acquisition.ts.
  const nciClosing = r.acquisition.nci_closing_gbp?.value ?? null;
  if (!st) fail(6, `Rollforward NCI not available: ${noStatements}`);
  else if (nciClosing === null) fail(6, 'nci_closing_gbp is missing from the acquisition figures');
  else {
    const nciRf = st.rollforward.filter((m) => m.component === 'nci').reduce((t, m) => t.plus(m.amount), ZERO);
    if (!nciRf.equals(nciClosing)) fail(6, `Rollforward NCI ${nciRf.toString()} ≠ nci_closing_gbp ${nciClosing.toString()}`);
  }

  // 7. Every reported figure has a source, or is null with a reason.
  const sourced = (what: string, value: Decimal | null, sources: string[], reason?: string) => {
    if (value === null ? !reason : sources.length === 0) fail(7, `${what} has ${value === null ? 'no value and no reason' : 'no source'}`);
  };
  if (st) {
    for (const x of st.balanceSheet) sourced(`Balance sheet "${x.name}"`, x.amount, x.sources);
    for (const x of st.profitAndLoss) sourced(`P&L "${x.name}"`, x.amount, x.sources);
    for (const x of st.changesInEquity) sourced(`Changes in equity "${x.line}"`, x.total, x.sources);
    for (const m of st.rollforward) sourced(`Rollforward ${m.id}/${m.component}`, m.amount, m.sources);
  }
  for (const x of r.consolidatedTb) sourced(`Consolidated TB ${x.account}`, x.amount, x.sources);
  for (const [k, f] of Object.entries(r.controlFigures)) sourced(`Control figure ${k}`, f.value, f.sources, f.reason);

  return failures;
}
