import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';
import { parseTbUs, parseTbUk } from '../src/parsers/index.js';
import { buildIndiaLines } from '../src/india.js';
import { mapLines, aggregate } from '../src/mapping.js';
import type { Line } from '../src/types.js';

const REAL = {
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  maps: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  groupCodedEntities: ['US'],
};

const sumEntity = (lines: Line[], entity: string) =>
  lines.filter((l) => l.entity === entity).reduce((t, l) => t.plus(l.amount!), new Decimal(0));

describe('mapLines on real data', () => {
  const parseIssues = new IssuesLog();
  const raw: Line[] = [
    ...parseTbUs('data/tb_us.csv', { entity: 'US', currency: 'USD', issues: parseIssues }),
    ...parseTbUk('data/tb_uk.csv', { entity: 'UK', currency: 'GBP', issues: parseIssues }),
    ...buildIndiaLines({
      tbPath: 'data/tb_in.csv', plPath: 'data/in_pl_monthly.csv', acquisitionDate: '2024-07-01', periodEnd: '2024-12-31',
      ctx: { entity: 'IN', currency: 'INR', issues: parseIssues },
    }),
  ];
  const issues = new IssuesLog();
  const mapped = mapLines(raw, { ...REAL, issues });
  const uk = (local: string) => mapped.filter((l) => l.entity === 'UK' && l.localCode === local);

  it('keeps every line', () => {
    expect(mapped).toHaveLength(raw.length);
  });

  it('UK local 1100 (Debtors) → group 1200, never group 1100 (Cash)', () => {
    const [l] = uk('1100');
    expect(l!.code).toBe('1200');
    expect(l!.name).toBe('Trade receivables');
    expect(l!.localName).toBe('Debtors control');
    expect(l!.sources).toEqual(['tb_uk.csv:4', 'map_uk.csv:4']);
    const ukCash = mapped.filter((x) => x.entity === 'UK' && x.code === '1100').map((x) => x.localCode).sort();
    expect(ukCash).toEqual(['1200', '1210']);
  });

  it('applies MO-001: UK 2310 → 2300 with override source and one MAP_OVERRIDE issue', () => {
    const [l] = uk('2310');
    expect(l!.code).toBe('2300');
    expect(l!.sources).toEqual(['tb_uk.csv:12', 'map_uk.csv:12', 'overrides.json#MO-001']);
    const ov = issues.all().filter((i) => i.code === 'MAP_OVERRIDE');
    expect(ov).toHaveLength(1);
    expect(ov[0]!.action).toBe('assumed');
    expect(ov[0]!.details!.overrideId).toBe('MO-001');
  });

  it('US keeps group codes, validated against group_coa', () => {
    const l = mapped.find((x) => x.entity === 'US' && x.code === '1250')!;
    expect(l.localCode).toBe('1250');
    expect(l.sources).toEqual(['tb_us.csv:4', 'group_coa.csv:4']);
  });

  it('UK 0030 → 1500 with local code kept as a string', () => {
    const [l] = uk('0030');
    expect(l!.code).toBe('1500');
    expect(l!.localCode).toBe('0030');
  });

  it('logs only the override (no blocked/flagged)', () => {
    expect(issues.byAction('blocked')).toHaveLength(0);
    expect(issues.byAction('flagged')).toHaveLength(0);
    expect(issues.all()).toHaveLength(1);
  });

  describe('aggregate', () => {
    const agg = aggregate(mapped);
    const get = (entity: string, code: string) => agg.filter((l) => l.entity === entity && l.code === code);

    it('each entity still sums to exactly 0', () => {
      for (const e of ['US', 'UK', 'IN']) expect(sumEntity(agg, e).isZero()).toBe(true);
    });

    it('one line per (entity, group code)', () => {
      const keys = agg.map((l) => `${l.entity}:${l.code}`);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it('UK group 1100 = Barclays + DBS, sources merged', () => {
      const [l] = get('UK', '1100');
      expect(l!.amount!.equals('1263010.00')).toBe(true);
      expect(l!.localCodes).toEqual(['1200', '1210']);
      expect(l!.sources).toEqual(['tb_uk.csv:2', 'map_uk.csv:2', 'tb_uk.csv:3', 'map_uk.csv:3']);
    });

    it('UK 6100 merges the two cost-centre wage rows', () => {
      expect(get('UK', '6100')[0]!.amount!.equals(1625000)).toBe(true);
    });

    it('IN 3200 = opening reserves + pre-acquisition profit', () => {
      expect(get('IN', '3200')[0]!.amount!.equals(-428000000)).toBe(true);
    });
  });
});

// ---------- fixtures ----------

const COA = 'account_code,account_name,account_type,statement,cash_flow_category,normal_balance\n' +
  '1100,Cash,Asset,BS,Cash,Debit\n1200,Trade receivables,Asset,BS,Operating,Debit\n' +
  '2300,Deferred income,Liability,BS,Operating,Credit\n4100,Revenue,Revenue,PL,Operating,Credit\n';

function setup(opts: { map?: string; overrides?: object[] }) {
  const d = mkdtempSync(join(tmpdir(), 'map-'));
  const coaPath = join(d, 'group_coa.csv');
  const mapPath = join(d, 'map_uk.csv');
  const overridesPath = join(d, 'overrides.json');
  writeFileSync(coaPath, COA);
  writeFileSync(mapPath, 'local_code,local_name,group_code\n' + (opts.map ?? '1100,Debtors,1200\n2310,Deferred income,4100\n'));
  writeFileSync(overridesPath, JSON.stringify({ mappingOverrides: opts.overrides ?? [], journalDecisions: {} }));
  const issues = new IssuesLog();
  return { issues, opts: { coaPath, overridesPath, maps: { UK: mapPath }, groupCodedEntities: ['US'], issues } };
}

const line = (entity: string, code: string, amount: string | null = '10.00'): Line => ({
  entity, code, currency: 'GBP', name: 'x', sources: [`tb_${entity.toLowerCase()}.csv:2`],
  ...(amount === null ? { amount: null, nullReason: 'bad' } : { amount: new Decimal(amount) }),
});

const MO = { id: 'MO-T', entity: 'UK', localCode: '2310', expectedFrom: '4100', to: '2300', reason: 'r', approvedBy: 'a', date: '2026-12-20' };

describe('mapLines guards', () => {
  it('unmapped local code → MAP_UNMAPPED (blocked), line excluded', () => {
    const { issues, opts } = setup({});
    const out = mapLines([line('UK', '9999')], opts);
    expect(out).toHaveLength(0);
    expect(issues.all()[0]).toMatchObject({ action: 'blocked', code: 'MAP_UNMAPPED', entity: 'UK', account: '9999' });
    expect(issues.all()[0]!.sources).toContain('tb_uk.csv:2');
  });

  it('map target not in COA → MAP_BAD_TARGET (blocked)', () => {
    const { issues, opts } = setup({ map: '1100,Debtors,1999\n' });
    expect(mapLines([line('UK', '1100')], opts)).toHaveLength(0);
    expect(issues.all()[0]).toMatchObject({ action: 'blocked', code: 'MAP_BAD_TARGET' });
  });

  it('US code not in COA → MAP_BAD_TARGET (blocked)', () => {
    const { issues, opts } = setup({});
    expect(mapLines([line('US', '9999')], opts)).toHaveLength(0);
    expect(issues.all()[0]).toMatchObject({ action: 'blocked', code: 'MAP_BAD_TARGET', entity: 'US' });
  });

  it('entity with no map and not group-coded → MAP_UNMAPPED', () => {
    const { issues, opts } = setup({});
    expect(mapLines([line('FR', '1100')], opts)).toHaveLength(0);
    expect(issues.all()[0]!.code).toBe('MAP_UNMAPPED');
  });

  it('stale override (map no longer says expectedFrom) → OVERRIDE_STALE, map value used', () => {
    const { issues, opts } = setup({ map: '2310,Deferred income,2300\n', overrides: [{ ...MO, expectedFrom: '4100' }] });
    const [l] = mapLines([line('UK', '2310')], opts);
    expect(l!.code).toBe('2300');
    expect(l!.sources).not.toContain('overrides.json#MO-T');
    expect(issues.all().map((i) => [i.action, i.code])).toEqual([['flagged', 'OVERRIDE_STALE']]);
  });

  it('override applied → MAP_OVERRIDE (assumed) with override source', () => {
    const { issues, opts } = setup({ overrides: [MO] });
    const [l] = mapLines([line('UK', '2310')], opts);
    expect(l!.code).toBe('2300');
    expect(l!.sources).toEqual(['tb_uk.csv:2', 'map_uk.csv:3', 'overrides.json#MO-T']);
    expect(issues.all()[0]).toMatchObject({ action: 'assumed', code: 'MAP_OVERRIDE' });
  });

  it('override with target not in COA → MAP_BAD_TARGET, not applied', () => {
    const { issues, opts } = setup({ overrides: [{ ...MO, to: '2999' }] });
    const [l] = mapLines([line('UK', '2310')], opts);
    expect(l!.code).toBe('4100');
    expect(issues.all()[0]).toMatchObject({ action: 'blocked', code: 'MAP_BAD_TARGET' });
  });

  it('duplicate local code in map → MAP_DUPLICATE, code unusable', () => {
    const { issues, opts } = setup({ map: '1100,Debtors,1200\n1100,Debtors again,1100\n' });
    expect(mapLines([line('UK', '1100')], opts)).toHaveLength(0);
    expect(issues.all().map((i) => i.code)).toContain('MAP_DUPLICATE');
  });

  it('null amount passes through with its reason', () => {
    const { opts } = setup({});
    const [l] = mapLines([line('UK', '1100', null)], opts);
    expect(l!.amount).toBeNull();
    expect(l!.nullReason).toBe('bad');
    expect(l!.code).toBe('1200');
  });

  it('aggregate: any null → null amount', () => {
    const { opts } = setup({});
    const agg = aggregate(mapLines([line('UK', '1100'), line('UK', '1100', null)], opts));
    expect(agg).toHaveLength(1);
    expect(agg[0]!.amount).toBeNull();
    expect(agg[0]!.nullReason).toBeTruthy();
  });
});
