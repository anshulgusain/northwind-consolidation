// Manual check script (not part of the product).
// Run: npx tsx scripts/check-mapping.ts
import { IssuesLog } from '../src/issues.js';
import { parseTbUk } from '../src/parsers/index.js';
import { mapLines, aggregate } from '../src/mapping.js';

const issues = new IssuesLog();

const raw = parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues });
const mapped = mapLines(raw, {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv' },
  groupCodedEntities: [],
  issues,
});
const agg = aggregate(mapped);

for (const code of ['4100', '6100', '2300', '1200', '6200', '1100']) {
  const line = agg.find((l) => l.entity === 'UK' && l.code === code);
  if (!line) {
    console.log(`${code}  (no line)`);
    continue;
  }
  const amount = line.amount === null ? `null (${line.nullReason})` : line.amount.toFixed(2);
  console.log(`${code}  ${amount}  ${line.sources.join(', ')}`);
}

console.log('\nIssues:');
console.log(JSON.stringify(issues.toJSON(), null, 2));
