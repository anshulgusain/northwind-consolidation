import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableJson, assertNotInData } from '../outputs.js';

export const SUGGESTIONS_ONLY = 'suggestions only — not applied; a human copies accepted items into config/overrides.json';
export const MAX_REASON = 500;

export const hashText = (text: string) => createHash('sha256').update(text).digest('hex');
/** sha256 of a value's canonical JSON (sorted keys). */
export const hashJson = (value: unknown) => hashText(stableJson(value));

export const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export function validReason(reason: string): string | null {
  const r = reason.trim();
  if (!r) return 'reason is empty';
  if (r.length > MAX_REASON) return `reason is longer than ${MAX_REASON} characters`;
  return null;
}

/** Writes a review file (sorted keys). Never inside data/. */
export function writeReview(outDir: string, file: string, payload: Record<string, unknown>): string {
  assertNotInData(outDir);
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, file);
  writeFileSync(path, stableJson(payload), 'utf8');
  return path;
}
