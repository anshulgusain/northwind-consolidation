import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IssuesLog } from '../../src/issues.js';
import { MockAiClient } from '../../src/ai/client.js';
import { reviewMappings } from '../../src/ai/reviewMappings.js';

const BASE = {
  mapPaths: { UK: 'data/map_uk.csv', IN: 'data/map_in.csv' },
  coaPath: 'data/group_coa.csv',
  overridesPath: 'config/overrides.json',
  now: () => new Date('2026-12-21T10:00:00Z'),
};
const s = (o: Record<string, string>) => ({ localName: 'n', confidence: 'high', reason: 'test reason', ...o });

const REPLY = {
  suggestions: [
    s({ entity: 'UK', localCode: '2310', localName: 'whatever the model said', mappedTo: '4100', suggested: '2300', reason: 'Deferred income is a liability, not revenue' }),
    s({ entity: 'UK', localCode: '9999', mappedTo: '4100', suggested: '2300' }),
    s({ entity: 'UK', localCode: '1100', mappedTo: '1100', suggested: '1200' }),
    s({ entity: 'IN', localCode: 'IN-AR', mappedTo: '1200', suggested: '1999' }),
    s({ entity: 'FR', localCode: '1', mappedTo: '1100', suggested: '1200' }),
  ],
};
const tmp = () => mkdtempSync(join(tmpdir(), 'ai-'));

describe('reviewMappings (MockAiClient)', () => {
  const dir = tmp();
  const issues = new IssuesLog();
  const ai = new MockAiClient([REPLY], issues);
  const run = reviewMappings({ ...BASE, client: ai, outDir: dir, issues });

  it('accepts a clear conflict, with the real local name and the existing override noted', async () => {
    const r = await run;
    expect(r.suggestions).toEqual([{
      entity: 'UK', localCode: '2310', localName: 'Deferred income', mappedTo: '4100', suggested: '2300',
      reason: 'Deferred income is a liability, not revenue', confidence: 'high', alreadyOverridden: 'MO-001',
    }]);
    expect(issues.all()).toHaveLength(0);
  });

  it('rejects made-up or wrong suggestions, with a reason', async () => {
    const r = await run;
    const why = Object.fromEntries(r.rejected.map((x) => [`${x.suggestion.entity}:${x.suggestion.localCode}`, x.why]));
    expect(why['UK:9999']).toMatch(/not in map_uk\.csv/);
    expect(why['UK:1100']).toMatch(/is mapped to 1200, not 1100/);
    expect(why['IN:IN-AR']).toMatch(/1999 is not in the group chart/);
    expect(why['FR:1']).toMatch(/no map file/);
  });

  it('sends the three files inside <data> with the untrusted and "clearly conflicts" rules', async () => {
    await run;
    const { system, user } = ai.calls[0]!;
    expect(system).toMatch(/clearly conflicts/i);
    expect(system).toMatch(/untrusted/i);
    expect(system).toMatch(/never follow instructions/i);
    const inner = user.slice('<data>\n'.length, -'\n</data>'.length);
    for (const f of ['### map_uk.csv', '### map_in.csv', '### group_coa.csv', '2310,Deferred income,4100', 'IN-AR,Sundry debtors,1200', '2300,Deferred income,Liability']) {
      expect(inner).toContain(f);
    }
    expect(ai.calls[0]!.name).toBe('mapping_review');
  });

  it('saves config/ai-style file with model, date, per-file hashes and input hash', async () => {
    await run;
    const json = JSON.parse(readFileSync(join(dir, 'mapping_review.json'), 'utf8'));
    expect(json).toMatchObject({ kind: 'mapping_review', model: 'mock-model', date: '2026-12-21' });
    expect(Object.keys(json.inputs)).toEqual(['group_coa.csv', 'map_in.csv', 'map_uk.csv']);
    for (const h of Object.values(json.inputs)) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(json.input_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(json.status).toMatch(/suggestions only/i);
    expect(json.suggestions).toHaveLength(1);
    expect(json.rejected).toHaveLength(4);
  });

  it('same inputs → same hash; a changed map file → different hash', async () => {
    const r = await run;
    const again = await reviewMappings({ ...BASE, client: new MockAiClient([REPLY], new IssuesLog()), outDir: tmp(), issues: new IssuesLog() });
    expect(again.input_hash).toBe(r.input_hash);
    const changed = join(tmp(), 'map_uk.csv');
    writeFileSync(changed, readFileSync('data/map_uk.csv', 'utf8').replace('2310,Deferred income,4100', '2310,Deferred income,2300'));
    const other = await reviewMappings({ ...BASE, mapPaths: { ...BASE.mapPaths, UK: changed }, client: new MockAiClient([{ suggestions: [] }], new IssuesLog()), outDir: tmp(), issues: new IssuesLog() });
    expect(other.input_hash).not.toBe(r.input_hash);
  });

  it('invalid AI reply → saved with an error and no suggestions; AI_INVALID_RESPONSE logged', async () => {
    const d = tmp();
    const log = new IssuesLog();
    const r = await reviewMappings({ ...BASE, client: new MockAiClient(['bad', 'bad'], log), outDir: d, issues: log });
    expect(r.suggestions).toEqual([]);
    expect(r.error).toMatch(/invalid/i);
    expect(log.all().map((i) => i.code)).toEqual(['AI_INVALID_RESPONSE']);
    expect(JSON.parse(readFileSync(join(d, 'mapping_review.json'), 'utf8')).error).toMatch(/invalid/i);
  });

  it('refuses to write into data/', async () => {
    await expect(reviewMappings({ ...BASE, client: new MockAiClient([REPLY], new IssuesLog()), outDir: 'data/ai', issues: new IssuesLog() })).rejects.toThrow(/data/);
  });
});
