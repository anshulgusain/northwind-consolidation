// Entry point: `npm run consolidate` (optionally `-- --out <dir>`).
// Runs the whole pipeline, then all control checks; writes output/ only if every check passes.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline, DEFAULT_CONFIG, type PipelineConfig } from './pipeline.js';
import { runChecks, type CheckFailure } from './checks.js';
import { buildOutputFiles, assertNotInData, OUTPUT_FILES } from './outputs.js';

export { OUTPUT_FILES };

export interface ConsolidateResult {
  exitCode: 0 | 1;
  failures: CheckFailure[];
  files: string[];
}

export function consolidate(opts: { outDir?: string; config?: PipelineConfig; quiet?: boolean } = {}): ConsolidateResult {
  const outDir = opts.outDir ?? 'output';
  const log = (msg: string) => { if (!opts.quiet) console.log(msg); };
  const err = (msg: string) => { if (!opts.quiet) console.error(msg); };
  assertNotInData(outDir);

  const result = runPipeline(opts.config ?? DEFAULT_CONFIG);
  const failures = runChecks(result);

  if (failures.length) {
    // Write nothing, and remove stale outputs so old numbers can't be mistaken for this run's.
    for (const f of OUTPUT_FILES) rmSync(join(outDir, f), { force: true });
    err(`Consolidation FAILED: ${failures.length} check failure(s). Nothing was written.`);
    for (const f of failures) err(`  [check ${f.check}] ${f.message}${f.sources.length ? ` (${f.sources.slice(0, 5).join(', ')}${f.sources.length > 5 ? ', …' : ''})` : ''}`);
    return { exitCode: 1, failures, files: [] };
  }

  const files = buildOutputFiles(result);
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  try {
    for (const name of OUTPUT_FILES) {
      const p = join(outDir, name);
      writeFileSync(p, files[name], 'utf8');
      written.push(p);
    }
  } catch (e) {
    for (const p of written) rmSync(p, { force: true });
    throw e;
  }

  const c = result.issues.counts();
  log(`Consolidation OK: 7 checks passed. Wrote ${written.length} files to ${resolve(outDir)}`);
  log(`Issues: ${result.issues.all().length} (blocked ${c.blocked}, assumed ${c.assumed}, flagged ${c.flagged}). See issues.json.`);
  return { exitCode: 0, failures: [], files: written };
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--out');
  const outDir = i > 0 ? process.argv[i + 1] : undefined;
  try {
    process.exitCode = consolidate(outDir ? { outDir } : {}).exitCode;
  } catch (e) {
    console.error(`Consolidation FAILED: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
