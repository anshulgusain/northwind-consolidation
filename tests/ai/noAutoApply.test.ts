import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync, mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consolidate, OUTPUT_FILES } from '../../src/index.js';

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('AI suggestions are never auto-applied', () => {
  it('only src/index.ts (issues only) may use the AI layer; no calculation module imports it or reads config/ai', () => {
    const offenders = tsFiles('src')
      .filter((p) => !p.startsWith(join('src', 'ai')) && p !== join('src', 'index.ts'))
      .filter((p) => /from ['"]\.{1,2}\/(.*\/)?ai\/|config\/ai/.test(readFileSync(p, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('numeric outputs are identical whether or not an AI review file exists in config/ai', () => {
    const target = join('config', 'ai', 'mapping_review.json');
    const created = !existsSync(target);
    const createdDir = !existsSync(join('config', 'ai'));
    const withoutDir = mkdtempSync(join(tmpdir(), 'noai-'));
    const withDir = mkdtempSync(join(tmpdir(), 'ai-'));
    try {
      if (created) {
        consolidate({ outDir: withoutDir, quiet: true });
        mkdirSync(join('config', 'ai'), { recursive: true });
        writeFileSync(target, JSON.stringify({ suggestions: [{ entity: 'UK', local_code: '1100', suggested_group_code: '1100' }] }));
      } else {
        consolidate({ outDir: withoutDir, quiet: true });
      }
      consolidate({ outDir: withDir, quiet: true });
      for (const f of OUTPUT_FILES.filter((x) => x !== 'issues.json')) expect(readFileSync(join(withDir, f), 'utf8')).toBe(readFileSync(join(withoutDir, f), 'utf8'));
    } finally {
      if (created) rmSync(target, { force: true });
      if (createdDir) rmSync(join('config', 'ai'), { recursive: true, force: true });
    }
  });
});
