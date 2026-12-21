// Entry point: `npm run consolidate` (optionally `-- --out <dir>`, `-- --ai-refresh`).
// Runs the whole pipeline, then all control checks; writes output/ only if every check passes.
// Default: no API calls; saved AI reviews in config/ai/ are added to issues.json as flagged suggestions.
// --ai-refresh: re-runs the AI reviewers first. AI output never changes any number in output/.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline, DEFAULT_CONFIG, type PipelineConfig } from './pipeline.js';
import { runChecks, type CheckFailure } from './checks.js';
import { buildOutputFiles, assertNotInData, OUTPUT_FILES } from './outputs.js';
import { IssuesLog } from './issues.js';
// AI layer: only ever adds flagged issues. It never changes a line, figure or decision.
import { addAiReviewIssues } from './ai/readReviews.js';
import { refreshAiReviews } from './ai/refresh.js';
import { createOpenAiClientFromEnv, type AiClient } from './ai/client.js';

export { OUTPUT_FILES };

export interface ConsolidateResult {
  exitCode: 0 | 1;
  failures: CheckFailure[];
  files: string[];
}

export interface ConsolidateOptions {
  outDir?: string;
  config?: PipelineConfig;
  quiet?: boolean;
  /** Where saved AI reviews live (read only here). */
  aiDir?: string;
}

/** Default run: no API calls. Saved AI reviews (if any) are added to issues.json as flagged suggestions. */
export function consolidate(opts: ConsolidateOptions = {}): ConsolidateResult {
  const outDir = opts.outDir ?? 'output';
  const log = (msg: string) => { if (!opts.quiet) console.log(msg); };
  const err = (msg: string) => { if (!opts.quiet) console.error(msg); };
  assertNotInData(outDir);

  const result = runPipeline(opts.config ?? DEFAULT_CONFIG);
  addAiReviewIssues({ aiDir: opts.aiDir ?? 'config/ai', config: result.config, issues: result.issues });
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

/**
 * `--ai-refresh`: run the AI reviewers first (rewrites config/ai/*.json), then consolidate as usual.
 * Without it, no AI client is created and no API call is made.
 */
export async function consolidateWithAi(opts: ConsolidateOptions & { aiRefresh?: boolean; aiClient?: AiClient }): Promise<ConsolidateResult> {
  if (opts.aiRefresh) {
    const aiDir = opts.aiDir ?? 'config/ai';
    const config = opts.config ?? DEFAULT_CONFIG;
    const aiIssues = new IssuesLog();
    const client = opts.aiClient ?? createOpenAiClientFromEnv(aiIssues);
    const { journals } = runPipeline(config);
    const r = await refreshAiReviews({ client, config, summary: journals.summary, aiDir, issues: aiIssues });
    if (!opts.quiet) {
      const c = r.journals.comparison;
      console.log(`AI refresh (${client.model}): ${r.mapping.suggestions.length} mapping suggestion(s), ${r.journals.findings.length} journal finding(s) → ${aiDir}`);
      console.log(`  Journals, AI vs rules: agreed ${c.agreed.length}, AI-only ${c.ai_only_concerns.length}, rules-only ${c.rules_only_holds.length}`);
      for (const i of aiIssues.all()) console.log(`  ${i.action} ${i.code}: ${i.message}`);
    }
  }
  return consolidate(opts);
}

export function parseArgs(argv: string[]): { outDir?: string; aiRefresh: boolean } {
  const i = argv.indexOf('--out');
  const outDir = i >= 0 ? argv[i + 1] : undefined;
  return { ...(outDir ? { outDir } : {}), aiRefresh: argv.includes('--ai-refresh') };
}

// CLI: npm run consolidate [-- --out <dir>] [-- --ai-refresh]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  consolidateWithAi(parseArgs(process.argv.slice(2))).then(
    (r) => { process.exitCode = r.exitCode; },
    (e) => { console.error(`Consolidation FAILED: ${(e as Error).message}`); process.exitCode = 1; },
  );
}
