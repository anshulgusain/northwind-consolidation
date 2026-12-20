import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssuesLog } from '../src/issues.js';

const base = { code: 'TEST', message: 'something', sources: ['tb_uk.csv:18'] };

describe('IssuesLog', () => {
  it('assigns sequential ids', () => {
    const log = new IssuesLog();
    const a = log.add({ ...base, action: 'flagged' });
    const b = log.add({ ...base, action: 'assumed' });
    expect(a.id).toBe('ISS-0001');
    expect(b.id).toBe('ISS-0002');
    expect(log.all()).toHaveLength(2);
  });

  it('shorthands set the action', () => {
    const log = new IssuesLog();
    expect(log.blocked(base).action).toBe('blocked');
    expect(log.assumed(base).action).toBe('assumed');
    expect(log.flagged(base).action).toBe('flagged');
  });

  it('rejects an invalid action', () => {
    const log = new IssuesLog();
    // @ts-expect-error invalid action on purpose
    expect(() => log.add({ ...base, action: 'ignored' })).toThrow();
  });

  it('rejects empty sources', () => {
    const log = new IssuesLog();
    expect(() => log.flagged({ ...base, sources: [] })).toThrow();
  });

  it('counts and hasBlocked', () => {
    const log = new IssuesLog();
    expect(log.hasBlocked()).toBe(false);
    log.flagged(base);
    log.flagged(base);
    log.blocked(base);
    expect(log.counts()).toEqual({ blocked: 1, assumed: 0, flagged: 2 });
    expect(log.hasBlocked()).toBe(true);
    expect(log.byAction('flagged')).toHaveLength(2);
  });

  it('serialises Decimals in details as full-precision strings', () => {
    const log = new IssuesLog();
    log.flagged({ ...base, details: { diff: new Decimal('0.123456789012345678'), nested: [new Decimal('1.50')] } });
    const json = JSON.parse(JSON.stringify(log.toJSON()));
    expect(json.issues[0].details.diff).toBe('0.123456789012345678');
    expect(json.issues[0].details.nested[0]).toBe('1.5');
  });

  it('writes issues.json and round-trips', () => {
    const dir = mkdtempSync(join(tmpdir(), 'issues-'));
    const path = join(dir, 'nested', 'issues.json');
    const log = new IssuesLog();
    log.assumed({ ...base, entity: 'UK', account: '0030' });
    log.write(path);
    const json = JSON.parse(readFileSync(path, 'utf8'));
    expect(json.counts).toEqual({ blocked: 0, assumed: 1, flagged: 0 });
    expect(json.issues[0]).toMatchObject({ id: 'ISS-0001', entity: 'UK', account: '0030', sources: ['tb_uk.csv:18'] });
  });

  it('refuses to write into data/', () => {
    const log = new IssuesLog();
    expect(() => log.write('data/issues.json')).toThrow();
  });
});
