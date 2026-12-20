import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Line } from './types.js';
import type { IssuesLog } from './issues.js';
import { readCsv, source } from './parsers/csv.js';

// ---------- loaders ----------

export interface CoaAccount {
  name: string;
  accountType: string;
  statement: string;
  source: string;
}

export function loadGroupCoa(path: string): Map<string, CoaAccount> {
  const coa = new Map<string, CoaAccount>();
  for (const { row, line } of readCsv(path)) {
    if (!row.account_code) continue;
    coa.set(row.account_code, {
      name: row.account_name ?? '',
      accountType: row.account_type ?? '',
      statement: row.statement ?? '',
      source: source(path, line),
    });
  }
  return coa;
}

export interface MapEntry {
  groupCode: string;
  source: string;
}

/** Local → group map for one entity. Duplicated local codes are removed (unusable) and logged. */
export function loadMap(path: string, entity: string, issues: IssuesLog): Map<string, MapEntry> {
  const map = new Map<string, MapEntry>();
  const seen = new Map<string, string[]>();
  for (const { row, line } of readCsv(path)) {
    const local = row.local_code;
    if (!local) continue;
    const src = source(path, line);
    seen.set(local, [...(seen.get(local) ?? []), src]);
    map.set(local, { groupCode: row.group_code ?? '', source: src });
  }
  for (const [local, srcs] of seen) {
    if (srcs.length > 1) {
      map.delete(local);
      issues.blocked({
        code: 'MAP_DUPLICATE',
        message: `Local code ${local} appears ${srcs.length} times in ${basename(path)}; not mapped`,
        entity,
        account: local,
        sources: srcs,
      });
    }
  }
  return map;
}

export const MappingOverrideSchema = z.object({
  id: z.string().min(1),
  entity: z.string().min(1),
  localCode: z.string().min(1),
  expectedFrom: z.string().min(1),
  to: z.string().min(1),
  reason: z.string().min(1),
  approvedBy: z.string().min(1),
  date: z.string().min(1),
});
export type MappingOverride = z.infer<typeof MappingOverrideSchema>;

export function loadOverrides(path: string): MappingOverride[] {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return z.object({ mappingOverrides: z.array(MappingOverrideSchema).default([]) }).parse(json).mappingOverrides;
}

// ---------- mapLines ----------

export interface MappingOptions {
  coaPath: string;
  overridesPath: string;
  /** entity → local-to-group map file. */
  maps: Record<string, string>;
  /** Entities whose TB already uses group codes (validated against the COA). */
  groupCodedEntities: string[];
  issues: IssuesLog;
}

const amountDetail = (l: Line) => (l.amount === null ? null : l.amount);

/**
 * Maps entity lines to group codes. Lookups are always by (entity, local code) in that entity's
 * map — never in the group chart directly, because local and group codes collide.
 * Blocked lines are excluded from the output; their amount and sources are in the issue.
 */
export function mapLines(lines: Line[], opts: MappingOptions): Line[] {
  const { issues } = opts;
  const coa = loadGroupCoa(opts.coaPath);
  const maps = new Map<string, Map<string, MapEntry>>();
  for (const [entity, path] of Object.entries(opts.maps)) maps.set(entity, loadMap(path, entity, issues));

  // Resolve overrides against the current map files.
  const ovSource = (o: MappingOverride) => `${basename(opts.overridesPath)}#${o.id}`;
  const active = new Map<string, MappingOverride>(); // key entity:localCode
  for (const o of loadOverrides(opts.overridesPath)) {
    const current = maps.get(o.entity)?.get(o.localCode);
    if (!current || current.groupCode !== o.expectedFrom) {
      issues.flagged({
        code: 'OVERRIDE_STALE',
        message: `Override ${o.id} expects ${o.entity} ${o.localCode} → ${o.expectedFrom}, but the map says ${current ? current.groupCode : 'nothing'}; not applied`,
        entity: o.entity,
        account: o.localCode,
        sources: [ovSource(o), ...(current ? [current.source] : [])],
        details: { overrideId: o.id, expectedFrom: o.expectedFrom, mapSays: current?.groupCode ?? null },
      });
      continue;
    }
    if (!coa.has(o.to)) {
      issues.blocked({
        code: 'MAP_BAD_TARGET',
        message: `Override ${o.id} targets ${o.to}, which is not in the group chart; not applied`,
        entity: o.entity,
        account: o.localCode,
        sources: [ovSource(o), current.source],
        details: { overrideId: o.id, to: o.to },
      });
      continue;
    }
    active.set(`${o.entity}:${o.localCode}`, o);
  }

  const out: Line[] = [];
  const overrideHits = new Map<string, string[]>(); // override id → affected line sources

  for (const l of lines) {
    const base = { entity: l.entity, account: l.code };

    if (opts.groupCodedEntities.includes(l.entity)) {
      const acct = coa.get(l.code);
      if (!acct) {
        issues.blocked({ ...base, code: 'MAP_BAD_TARGET', message: `${l.entity} code ${l.code} is not in the group chart`, sources: l.sources, details: { amount: amountDetail(l) } });
        continue;
      }
      out.push({ ...l, localCode: l.code, localName: l.name, name: acct.name, sources: [...l.sources, acct.source] });
      continue;
    }

    const map = maps.get(l.entity);
    const entry = map?.get(l.code);
    if (!entry) {
      issues.blocked({
        ...base,
        code: 'MAP_UNMAPPED',
        message: map ? `${l.entity} local code ${l.code} has no mapping` : `No map file for entity ${l.entity}`,
        sources: l.sources,
        details: { amount: amountDetail(l) },
      });
      continue;
    }

    const ov = active.get(`${l.entity}:${l.code}`);
    const target = ov ? ov.to : entry.groupCode;
    const acct = coa.get(target);
    if (!acct) {
      issues.blocked({ ...base, code: 'MAP_BAD_TARGET', message: `${l.entity} ${l.code} maps to ${target}, which is not in the group chart`, sources: [...l.sources, entry.source], details: { target, amount: amountDetail(l) } });
      continue;
    }
    const sources = [...l.sources, entry.source, ...(ov ? [ovSource(ov)] : [])];
    if (ov) overrideHits.set(ov.id, [...(overrideHits.get(ov.id) ?? []), ...l.sources]);
    out.push({ ...l, code: target, name: acct.name, localCode: l.code, localName: l.name, sources });
  }

  for (const o of active.values()) {
    const hits = overrideHits.get(o.id);
    if (!hits) continue;
    issues.assumed({
      code: 'MAP_OVERRIDE',
      message: `Override ${o.id}: ${o.entity} ${o.localCode} mapped to ${o.to} instead of ${o.expectedFrom}. ${o.reason}`,
      entity: o.entity,
      account: o.localCode,
      sources: [ovSource(o), maps.get(o.entity)!.get(o.localCode)!.source, ...hits],
      details: { overrideId: o.id, from: o.expectedFrom, to: o.to, approvedBy: o.approvedBy, date: o.date },
    });
  }
  return out;
}

// ---------- aggregate ----------

export type AggregatedLine = Line & { localCodes: string[] };

/**
 * Sums mapped lines by (entity, group code), merging sources and local codes.
 * Drops costCentre / txnCurrency / txnAmount: foreign-currency retranslation (policy 3)
 * must run BEFORE aggregation.
 */
export function aggregate(lines: Line[]): AggregatedLine[] {
  const groups = new Map<string, Line[]>();
  for (const l of lines) {
    const k = `${l.entity}\u0000${l.code}`;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const out: AggregatedLine[] = [];
  for (const rows of groups.values()) {
    const first = rows[0]!;
    const currencies = new Set(rows.map((r) => r.currency));
    if (currencies.size > 1) throw new Error(`Mixed currencies for ${first.entity}:${first.code}: ${[...currencies].join(', ')}`);
    const sources = [...new Set(rows.flatMap((r) => r.sources))];
    const localCodes = [...new Set(rows.map((r) => r.localCode ?? r.code))];
    const nulls = rows.filter((r) => r.amount === null);
    const agg: AggregatedLine = {
      entity: first.entity,
      code: first.code,
      name: first.name,
      currency: first.currency,
      amount: nulls.length ? null : rows.reduce((t, r) => t.plus(r.amount!), new Decimal(0)),
      sources,
      localCodes,
    };
    if (nulls.length) agg.nullReason = [...new Set(nulls.map((r) => r.nullReason ?? 'amount missing'))].join('; ');
    out.push(agg);
  }
  return out;
}
