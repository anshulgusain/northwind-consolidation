import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines } from '../src/mapping.js';
import { postJournals } from '../src/journals.js';
import { parseAcquisitionNote, computeAcquisition } from '../src/acquisition.js';
import type { Line } from '../src/types.js';

const END = '2024-12-31';
const MAPPING = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};

function realLines(): Line[] {
  const s = new IssuesLog();
  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: s }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: s }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: END,
      ctx: { entity: 'IN', currency: 'INR', issues: s },
    }),
  ];
  const tb = mapLines(raw, { ...MAPPING, issues: s });
  const { lines } = postJournals({
    path: 'data/adjustments.json', overridesPath: 'config/overrides.json', mapping: MAPPING,
    currencies: { US: 'USD', UK: 'GBP', IN: 'INR' }, tbLines: tb, periodStart: '2024-01-01', periodEnd: END, issues: s,
  });
  return [...tb, ...lines];
}

const f2 = (d: Decimal | null | undefined) => d?.toFixed(2) ?? null;

describe('parseAcquisitionNote (real)', () => {
  it('extracts consideration, net assets and date with line sources', () => {
    const issues = new IssuesLog();
    const n = parseAcquisitionNote('data/acquisition_note.md', issues);
    expect(n.consideration!.amount.equals(690000000)).toBe(true);
    expect(n.consideration!.currency).toBe('INR');
    expect(n.consideration!.source).toBe('acquisition_note.md:5');
    expect(n.netAssets!.total.equals(678000000)).toBe(true);
    expect(n.netAssets!.totalSource).toBe('acquisition_note.md:14');
    expect(n.netAssets!.components.map((c) => c.amount.toString())).toEqual(['250000000', '410000000', '18000000']);
    expect(n.completionDate!.date).toBe('2024-07-01');
    expect(issues.all()).toHaveLength(0);
  });
});

describe('computeAcquisition (real data)', () => {
  const lines = realLines();
  const issues = new IssuesLog();
  const { figures: f } = computeAcquisition({
    entity: 'IN', notePath: 'data/acquisition_note.md', entitiesPath: 'data/entities.csv', periodEnd: END,
    lines: lines.filter((l) => l.entity === 'IN'),
    parentInvestment: lines.find((l) => l.entity === 'US' && l.code === '1610')!,
    issues,
  });

  it('INR: NCI and goodwill', () => {
    expect(f.nci_acquisition_inr!.value!.equals(135600000)).toBe(true);
    expect(f.goodwill_inr!.value!.equals(147600000)).toBe(true);
    expect(f.goodwill_inr!.currency).toBe('INR');
  });

  it('GBP goodwill at spot and closing; difference to translation reserve', () => {
    expect(f2(f.goodwill_gbp_spot!.value)).toBe('1399759.91');
    expect(f2(f.goodwill_gbp_closing!.value)).toBe('1375815.07');
    expect(f2(f.goodwill_translation_diff_gbp!.value)).toBe('-23944.83');
    expect(f2(f.nci_acquisition_gbp!.value)).toBe('1285958.29');
  });

  it('India profit and closing net assets from the lines (after posted journals)', () => {
    expect(f.h2_profit_inr!.value!.equals(37750000)).toBe(true);
    expect(f.closing_net_assets_inr!.value!.equals(715750000)).toBe(true);
  });

  it('translation difference on net assets and NCI', () => {
    expect(f2(f.na_translation_diff_gbp!.value)).toBe('-108325.85');
    expect(f2(f.nci_translation_diff_gbp!.value)).toBe('-21665.17');
    expect(f2(f.owners_translation_diff_gbp!.value)).toBe('-86660.68');
    expect(f2(f.nci_profit_share_gbp!.value)).toBe('70042.43');
    expect(f2(f.nci_closing_gbp!.value)).toBe('1334335.55');
    expect(f2(f.owners_translation_reserve_gbp!.value)).toBe('-110605.51');
  });

  it('full precision kept (not rounded)', () => {
    expect(f.goodwill_gbp_spot!.value!.toString()).toBe('1399759.9070354578815');
  });

  it('figures carry their sources', () => {
    expect(f.goodwill_inr!.sources).toEqual(expect.arrayContaining(['acquisition_note.md:5', 'acquisition_note.md:14', 'entities.csv:4']));
    expect(f.goodwill_gbp_spot!.sources).toEqual(expect.arrayContaining(['fx_rates.csv:5', 'fx_rates.csv:10']));
    expect(f.goodwill_gbp_closing!.sources).toEqual(expect.arrayContaining(['fx_rates.csv:6', 'fx_rates.csv:11']));
    expect(f.h2_profit_inr!.sources).toEqual(expect.arrayContaining(['in_pl_monthly.csv:5', 'adjustments.json#JE-012']));
    expect(f.nci_closing_gbp!.sources).toEqual(expect.arrayContaining(['entities.csv:4', 'fx_rates.csv:4', 'fx_rates.csv:9']));
    for (const fig of Object.values(f)) expect(fig.sources.length).toBeGreaterThan(0);
  });

  it('no issues on real data (incl. investment cross-check with US 1610)', () => {
    expect(issues.all()).toEqual([]);
  });
});

// ---------- fixtures ----------

const NOTE = (o: { consideration?: string | null; sc?: string; date?: string } = {}) => [
  '# Acquisition',
  '',
  `- **Completion date:** ${o.date ?? '1 July 2024'}`,
  '- **Interest acquired:** some',
  o.consideration === null ? '- **Payment:** cash' : `- **Consideration:** INR ${o.consideration ?? '690'}, paid in cash.`,
  '- **Net assets at completion**:',
  '',
  '| Item | INR |',
  '| --- | --- |',
  `| Equity share capital | ${o.sc ?? '250'} |`,
  '| Reserves | 410 |',
  '| Profit | 18 |',
  '| **Net assets at completion** | **678** |',
  '',
].join('\n');

const ENTITIES = (own = '80', date = '2024-07-01') =>
  'entity_id,legal_name,country,functional_currency,ownership_pct,acquisition_date,financial_year_end,erp_system,tb_file\n' +
  `IN,India,India,INR,${own},${date},31-Mar,Tally,tb_in.csv\n`;

const IN = (code: string, amt: number): Line => ({ entity: 'IN', code, currency: 'INR', amount: new Decimal(amt), sources: [`tb_in.csv:${code}`] });
const FIX_LINES = [IN('1100', 720), IN('4100', -100), IN('5100', 58), IN('3100', -250), IN('3200', -410), IN('3200', -18)];

function fixture(o: { note?: string; entities?: string; fx?: string; parentInvestment?: Line } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'acq-'));
  const p = (n: string, c: string) => { const x = join(d, n); writeFileSync(x, c); return x; };
  const issues = new IssuesLog();
  const res = computeAcquisition({
    entity: 'IN', notePath: p('acquisition_note.md', o.note ?? NOTE()), entitiesPath: p('entities.csv', o.entities ?? ENTITIES()),
    ...(o.fx ? { fxPath: p('fx_rates.csv', o.fx) } : {}), periodEnd: END, lines: FIX_LINES,
    ...(o.parentInvestment ? { parentInvestment: o.parentInvestment } : {}), issues,
  });
  return { f: res.figures, issues, codes: issues.all().map((i) => i.code) };
}

describe('computeAcquisition guards', () => {
  it('fixture baseline: no issues', () => {
    const { f, codes } = fixture();
    expect(codes).toEqual([]);
    expect(f.goodwill_inr!.value!.equals(147.6)).toBe(true);
  });

  it('missing consideration → goodwill null + ACQ_INPUT_MISSING', () => {
    const { f, codes } = fixture({ note: NOTE({ consideration: null }) });
    expect(f.goodwill_inr!.value).toBeNull();
    expect(f.goodwill_inr!.nullReason).toBeTruthy();
    expect(f.goodwill_gbp_closing!.value).toBeNull();
    expect(codes).toContain('ACQ_INPUT_MISSING');
    expect(f.nci_acquisition_inr!.value!.equals(135.6)).toBe(true); // NCI does not need consideration
  });

  it('net-asset components not summing to total → ACQ_NA_MISMATCH', () => {
    const { codes } = fixture({ note: NOTE({ sc: '251' }) });
    expect(codes).toContain('ACQ_NA_MISMATCH');
  });

  it('note date ≠ entities.csv acquisition date → ACQ_DATE_MISMATCH', () => {
    const { codes } = fixture({ note: NOTE({ date: '2 July 2024' }) });
    expect(codes).toContain('ACQ_DATE_MISMATCH');
  });

  it('no spot rate → spot figures null; closing-only figures still computed', () => {
    const fx = readFileSync('data/fx_rates.csv', 'utf8').split('\n').filter((l) => !l.includes(',spot,')).join('\n');
    const { f, codes } = fixture({ fx });
    expect(f.goodwill_gbp_spot!.value).toBeNull();
    expect(f.nci_acquisition_gbp!.value).toBeNull();
    expect(f.nci_closing_gbp!.value).toBeNull();
    expect(f.goodwill_gbp_closing!.value).not.toBeNull();
    expect(codes).toContain('FX_RATE_MISSING');
  });

  it('ownership is read from entities.csv (60% → NCI 40%)', () => {
    const { f } = fixture({ entities: ENTITIES('60') });
    expect(f.nci_acquisition_inr!.value!.equals(new Decimal(678).times('0.4'))).toBe(true);
    expect(f.goodwill_inr!.value!.equals(new Decimal(690).plus(271.2).minus(678))).toBe(true);
  });

  it('parent investment not matching consideration at spot → ACQ_INVESTMENT_MISMATCH', () => {
    const inv: Line = { entity: 'US', code: '1610', currency: 'USD', amount: new Decimal('9.27'), sources: ['tb_us.csv:10'] };
    const { codes } = fixture({ parentInvestment: inv }); // 690 / 83.39 = 8.27
    expect(codes).toEqual(['ACQ_INVESTMENT_MISMATCH']);
  });
});
