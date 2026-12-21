// Independent check of control_figures_ag.json.
// Recomputes every control figure straight from the raw files in data/ and config/overrides.json,
// with its own short code. It does NOT import anything from src/: the real pipeline is run as a
// separate process (the CLI) and only its output file is read.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'csv-parse/sync';
import { Decimal } from 'decimal.js';

const D = (x: Decimal.Value) => new Decimal(x);
const ZERO = D(0);
type Row = Record<string, string>;
const csv = (f: string) => parse(readFileSync(join('data', f), 'utf8'), { columns: true, skip_empty_lines: true, trim: true }) as Row[];
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

// ---------- reference data ----------
const fx = csv('fx_rates.csv');
const rate = (base: string, quote: string, type: string) => {
  const r = fx.find((x) => x.base_currency === base && x.quote_currency === quote && x.rate_type === type);
  return r ? D(r.rate!) : null;
};
const usdPerGbp = (t: string) => rate('GBP', 'USD', t)!;
const inrPerGbp = (t: string) => usdPerGbp(t).times(rate('USD', 'INR', t)!); // policy 2: product of same-type rates

const coaType = new Map(csv('group_coa.csv').map((r) => [r.account_code!, r.account_type!]));
const overrides = json('config/overrides.json');
function loadMap(file: string, entity: string) {
  const m = new Map(csv(file).map((r) => [r.local_code!, r.group_code!]));
  for (const o of overrides.mappingOverrides ?? []) if (o.entity === entity && m.get(o.localCode) === o.expectedFrom) m.set(o.localCode, o.to);
  return m;
}
const maps: Record<string, Map<string, string> | null> = { US: null, UK: loadMap('map_uk.csv', 'UK'), IN: loadMap('map_in.csv', 'IN') };
const groupCode = (entity: string, local: string) => (entity === 'US' ? (coaType.has(local) ? local : undefined) : maps[entity]!.get(local));

// ---------- local ledgers by (entity, group code) ----------
const ledger: Record<string, Map<string, Decimal>> = { US: new Map(), UK: new Map(), IN: new Map() };
const add = (e: string, code: string, amt: Decimal) => ledger[e]!.set(code, (ledger[e]!.get(code) ?? ZERO).plus(amt));
const bal = (e: string, code: string) => ledger[e]!.get(code) ?? ZERO;
const sumWhere = (e: string, pred: (code: string) => boolean) => [...ledger[e]!].filter(([c]) => pred(c)).reduce((t, [, a]) => t.plus(a), ZERO);
const isPL = (c: string) => /^[4-8]/.test(c);
const isBS = (c: string) => /^[12]/.test(c);

for (const r of csv('tb_us.csv')) add('US', r.account_code!, D(r.debit!).minus(r.credit!));
for (const r of csv('tb_uk.csv')) add('UK', groupCode('UK', r.nominal_code!)!, D(r.balance!));
// India: balance sheet from tb_in; P&L only for Jul–Dec from the monthly file; Apr–Jun profit to reserves.
const monthly = csv('in_pl_monthly.csv');
const signed = (r: Row) => (r.dr_cr === 'Dr' ? D(r.amount!) : D(r.amount!).neg());
const plCodes = new Set(monthly.map((r) => r.ledger_code));
for (const r of csv('tb_in.csv')) if (!plCodes.has(r.ledger_code)) add('IN', groupCode('IN', r.ledger_code!)!, signed(r));
let preAcq = ZERO;
for (const r of monthly) {
  if (r.month! >= '2024-07') add('IN', groupCode('IN', r.ledger_code!)!, signed(r));
  else preAcq = preAcq.plus(signed(r));
}
add('IN', '3200', preAcq);

// ---------- journals (policy 6 + rules) ----------
const journals = { posted: [] as string[], rejected: [] as string[], held: [] as string[] };
const decisions = overrides.journalDecisions ?? {};
const seen = new Set<string>();
for (const e of json('data/adjustments.json').entries) {
  const lines = e.lines.map((l: Row) => ({ acct: l.account!, amt: D(l.debit!).minus(l.credit!), sig: `${l.account}:${D(l.debit!)}:${D(l.credit!)}` }));
  const total = lines.reduce((t: Decimal, l: { amt: Decimal }) => t.plus(l.amt), ZERO);
  if (!total.isZero() || e.date < '2024-01-01' || e.date > '2024-12-31') { journals.rejected.push(e.id); continue; }
  const sig = `${e.entity}|${lines.map((l: { sig: string }) => l.sig).sort().join(',')}`;
  const mapped = lines.map((l: { acct: string; amt: Decimal }) => ({ code: groupCode(e.entity, l.acct), amt: l.amt }));
  if (mapped.some((l: { code?: string }) => !l.code)) { seen.add(sig); journals.held.push(e.id); continue; }
  if (seen.has(sig)) { journals.held.push(e.id); continue; }
  seen.add(sig);
  const delta = new Map<string, Decimal>();
  for (const l of mapped) delta.set(l.code!, (delta.get(l.code!) ?? ZERO).plus(l.amt));
  const flips = [...delta].some(([c, d]) => coaType.get(c) === 'Liability' && bal(e.entity, c).lte(0) && bal(e.entity, c).plus(d).gt(0));
  if (flips || decisions[e.id]?.decision === 'hold') { journals.held.push(e.id); continue; }
  journals.posted.push(e.id);
  for (const l of mapped) add(e.entity, l.code!, l.amt);
}

// ---------- UK: invoice in transit (policy 5) and USD payable retranslation (policy 3) ----------
const ic = csv('intercompany.csv');
const ukBookedPayable = D(csv('tb_uk.csv').find((r) => r.nominal_code === '2150')!.balance!); // before any adjustment
const ukPayableUsdTb = D(csv('tb_uk.csv').find((r) => r.nominal_code === '2150')!.txn_amount!);
const inTransitUsd = [...new Set(ic.map((r) => r.doc_ref))]
  .map((ref) => ic.filter((r) => r.doc_ref === ref))
  .filter((rows) => new Set(rows.map((r) => r.reporting_entity)).size === 1 && rows[0]!.counterparty === 'UK')
  .reduce((t, rows) => t.plus(rows[0]!.doc_amount!), ZERO);
const inTransitGbp = inTransitUsd.div(usdPerGbp('closing'));
add('UK', '6300', inTransitGbp);
add('UK', '2150', inTransitGbp.neg());
const payableClosingGbp = ukPayableUsdTb.minus(inTransitUsd).div(usdPerGbp('closing'));
const fxDiff = payableClosingGbp.minus(bal('UK', '2150'));
add('UK', '2150', fxDiff);
add('UK', '7300', fxDiff.neg());
const sgdClosing = rate('GBP', 'SGD', 'closing'); // none in the file → SGD bank cannot be retranslated

// ---------- translate to GBP (policy 2) ----------
const toGbp = (e: string, code: string, amt: Decimal) => {
  if (e === 'UK') return amt;
  const r = e === 'US' ? (isBS(code) ? usdPerGbp('closing') : usdPerGbp('average')) : isBS(code) ? inrPerGbp('closing') : inrPerGbp('h2_average');
  return amt.div(r);
};
const gbp = new Map<string, Decimal>(); // group code → GBP, all entities, equity excluded
for (const e of ['US', 'UK', 'IN']) for (const [c, a] of ledger[e]!) if (!c.startsWith('3')) gbp.set(c, (gbp.get(c) ?? ZERO).plus(toGbp(e, c, a)));
const g = (c: string) => gbp.get(c) ?? ZERO;

// ---------- acquisition (policy 4, proportionate NCI) ----------
const note = readFileSync('data/acquisition_note.md', 'utf8');
const consideration = D(note.match(/\*\*Consideration:\*\*\s*INR\s*([\d,]+)/)![1]!.replace(/,/g, ''));
const naAcq = D(note.match(/\*\*Net assets at completion\*\*\s*\|\s*\*\*([\d,]+)\*\*/)![1]!.replace(/,/g, ''));
const own = D(csv('entities.csv').find((r) => r.entity_id === 'IN')!.ownership_pct!).div(100);
const nciShare = D(1).minus(own);
const goodwillInr = consideration.plus(nciShare.times(naAcq)).minus(naAcq);
const goodwillClose = goodwillInr.div(inrPerGbp('closing'));
const goodwillDiff = goodwillClose.minus(goodwillInr.div(inrPerGbp('spot')));
const inProfitInr = sumWhere('IN', isPL).neg();
const inNaDiff = sumWhere('IN', isBS).div(inrPerGbp('closing')).minus(naAcq.div(inrPerGbp('spot')).plus(inProfitInr.div(inrPerGbp('h2_average'))));
const profitNci = nciShare.times(inProfitInr.div(inrPerGbp('h2_average')));
const nciClosing = nciShare.times(naAcq).div(inrPerGbp('spot')).plus(profitNci).plus(nciShare.times(inNaDiff));

// ---------- US translation difference (net assets excluding investments; India cash leaves at spot) ----------
const usEquity = sumWhere('US', (c) => c.startsWith('3')).neg();
const usProfit = sumWhere('US', isPL).neg();
const usOpenEx = usEquity.minus(bal('US', '1600'));
const usCloseEx = usOpenEx.plus(usProfit).minus(bal('US', '1610'));
const usDiff = usCloseEx.div(usdPerGbp('closing'))
  .minus(usOpenEx.div(usdPerGbp('opening')).plus(usProfit.div(usdPerGbp('average'))).minus(bal('US', '1610').div(usdPerGbp('spot'))));

// ---------- group figures ----------
const ELIMINATED = new Set(['1600', '1610', '1250', '2150']);
const totalAssets = [...gbp].filter(([c]) => coaType.get(c) === 'Asset' && !ELIMINATED.has(c)).reduce((t, [, a]) => t.plus(a), ZERO).plus(goodwillClose);
const totalLiabilities = [...gbp].filter(([c]) => coaType.get(c) === 'Liability' && !ELIMINATED.has(c)).reduce((t, [, a]) => t.plus(a), ZERO).neg();
const groupProfit = [...gbp].filter(([c]) => isPL(c)).reduce((t, [, a]) => t.plus(a), ZERO).neg(); // IC fee elimination nets to 0 in P&L
const icTotal = bal('US', '1250').div(usdPerGbp('closing')).minus(ukBookedPayable.neg());

const INDEPENDENT: Record<string, Decimal | null> = {
  goodwill_closing: goodwillClose,
  group_profit: groupProfit,
  group_revenue: g('4100').neg(),
  'intercompany_difference.total': icTotal,
  'intercompany_difference.in_transit': inTransitGbp,
  'intercompany_difference.fx_retranslation': fxDiff.neg(),
  nci_closing: nciClosing,
  profit_nci: profitNci,
  profit_owners: groupProfit.minus(profitNci),
  sgd_bank_gbp: sgdClosing ? D(1) : null, // only null-ness is compared
  total_assets: totalAssets,
  // As published: total equity = rounded assets − rounded liabilities.
  total_equity: D(totalAssets.toFixed(2)).minus(totalLiabilities.toFixed(2)),
  translation_reserve_movement: usDiff.plus(own.times(inNaDiff)).plus(goodwillDiff),
};

// ---------- the pipeline's output, produced by a separate process ----------
let output: Record<string, unknown>;
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'independent-'));
  const r = spawnSync('npx', ['tsx', 'src/index.ts', '--out', dir], { encoding: 'utf8', timeout: 60000 });
  expect(r.status, r.stderr).toBe(0);
  output = json(join(dir, 'control_figures_ag.json'));
}, 60000);

const outValue = (key: string): unknown => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], output);

describe('control figures recomputed independently from raw inputs (no src/ imports)', () => {
  it.each(Object.keys(INDEPENDENT).filter((k) => k !== 'sgd_bank_gbp'))('%s matches to the penny', (key) => {
    const mine = INDEPENDENT[key]!;
    const theirs = outValue(key);
    expect(typeof theirs).toBe('number');
    expect(mine.toFixed(2)).toBe((theirs as number).toFixed(2));
  });

  it('sgd_bank_gbp is null with a reason, because there is no GBP/SGD closing rate', () => {
    expect(INDEPENDENT.sgd_bank_gbp).toBeNull();
    expect(output.sgd_bank_gbp).toMatchObject({ value: null, reason: expect.any(String) });
  });

  it('journals: same posted / rejected / held ids and counts', () => {
    expect(output.journals).toEqual({
      posted: journals.posted.length, rejected: journals.rejected.length, held: journals.held.length,
      ids: { posted: journals.posted, rejected: journals.rejected, held: journals.held },
    });
  });

  it('intercompany difference: causes add up to the total', () => {
    expect(icTotal.minus(inTransitGbp).minus(fxDiff.neg()).abs().lt('0.000001')).toBe(true);
  });

  it('balance sheet balances: total equity ≈ opening equity + profit + translation + NCI on acquisition (within 0.01)', () => {
    const opening = csv('prior_year_group.csv').reduce((t, r) => t.plus(r.amount_gbp!), ZERO);
    const rollforward = opening.plus(groupProfit).plus(usDiff).plus(inNaDiff).plus(goodwillDiff).plus(nciShare.times(naAcq).div(inrPerGbp('spot')));
    expect(totalAssets.minus(totalLiabilities).minus(rollforward).abs().lte('0.01')).toBe(true);
  });

  it('output has exactly the 12 brief keys', () => {
    expect(Object.keys(output)).toEqual([
      'goodwill_closing', 'group_profit', 'group_revenue', 'intercompany_difference', 'journals', 'nci_closing',
      'profit_nci', 'profit_owners', 'sgd_bank_gbp', 'total_assets', 'total_equity', 'translation_reserve_movement',
    ]);
  });
});
