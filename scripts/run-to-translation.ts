// Manual check script (not part of the product).
// Runs parse → map → journals → entity adjustments → aggregate → translate on the real data
// and prints GBP/INR cross rates, translated profit and 1100 Cash per entity, and the issues.
// Run: npx tsx scripts/run-to-translation.ts
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines, aggregate } from '../src/mapping.js';
import { postJournals } from '../src/journals.js';
import { applyEntityAdjustments } from '../src/entityAdjustments.js';
import { getRate, translateLines } from '../src/fx.js';
import type { Line } from '../src/types.js';

const END = '2024-12-31';
const CURRENCIES = { US: 'USD', UK: 'GBP', IN: 'INR' };
const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};
const issues = new IssuesLog();

const raw: Line[] = [
  ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues }),
  ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues }),
  ...buildIndiaLines({
    tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: END,
    ctx: { entity: 'IN', currency: 'INR', issues },
  }),
];
const tb = mapLines(raw, { ...MAPPING, issues });
const journals = postJournals({
  path: 'data/adjustments.json', overridesPath: 'config/overrides.json', mapping: MAPPING,
  currencies: CURRENCIES, tbLines: tb, periodStart: '2024-01-01', periodEnd: END, issues,
});
const adjusted = applyEntityAdjustments({
  lines: [...tb, ...journals.lines], entities: ['UK'], currencies: CURRENCIES,
  intercompanyPath: 'data/intercompany.csv', fxPath: 'data/fx_rates.csv', coaPath: 'data/group_coa.csv',
  periodEnd: END, inTransitAccounts: { UK: { debit: '6300', credit: '2150' } }, fxDifferenceAccount: '7300', issues,
});
const agg = aggregate(adjusted.lines);

const rateIssues = new IssuesLog();
console.log('GBP/INR cross rates (INR per GBP):');
for (const [type, asOf] of [['closing', END], ['h2_average', undefined], ['spot', '2024-07-01']] as const) {
  const r = getRate('GBP', 'INR', type, { issues: rateIssues, ...(asOf ? { asOf } : {}) });
  console.log(`  ${type.padEnd(11)} ${r ? r.rate.toString().padEnd(12) : 'null'.padEnd(12)} ${r ? r.sources.join(', ') : ''}`);
}

console.log('\nTranslated (GBP):');
console.log('  entity  profit (credit +)            1100 Cash                   P&L rate');
for (const e of ['US', 'UK', 'IN']) {
  const { translated } = translateLines(agg.filter((l) => l.entity === e), e, { issues, periodEnd: END });
  const pl = translated.filter((l) => /^[4-8]/.test(l.code));
  const profit = pl.reduce((t, l) => (l.amount === null ? t : t.plus(l.amount)), new Decimal(0)).neg();
  const cash = translated.find((l) => l.code === '1100');
  const t = pl[0]?.translation;
  const plRate = t ? `${t.rateType} ${t.rate.toString()}` : 'GBP (none)';
  console.log(`  ${e.padEnd(7)} ${profit.toString().padEnd(28)} ${(cash?.amount?.toString() ?? 'n/a').padEnd(27)} ${plRate}`);
  console.log(`          (2dp: ${profit.toFixed(2)} / ${cash?.amount?.toFixed(2) ?? 'n/a'})`);
}

console.log(`\nJournals: ${journals.summary.posted.length} posted / ${journals.summary.rejected.length} rejected / ${journals.summary.held.length} held`);
console.log(`Issues: ${issues.all().length} (${Object.entries(issues.counts()).map(([k, v]) => `${k} ${v}`).join(', ')}); rate-lookup issues: ${rateIssues.all().length}`);
for (const i of issues.all()) console.log(`  ${i.id}  ${i.action.padEnd(8)} ${i.code}`);
