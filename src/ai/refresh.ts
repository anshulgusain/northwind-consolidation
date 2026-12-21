import type { IssuesLog } from '../issues.js';
import type { JournalSummary } from '../journals.js';
import type { PipelineConfig } from '../pipeline.js';
import type { AiClient } from './client.js';
import { reviewMappings, type MappingReview } from './reviewMappings.js';
import { reviewJournals, type JournalReview } from './reviewJournals.js';

/** Runs both AI reviewers and rewrites config/ai/*.json. Suggestions only; nothing is applied. */
export async function refreshAiReviews(opts: {
  client: AiClient;
  config: PipelineConfig;
  summary: JournalSummary;
  aiDir: string;
  issues: IssuesLog;
}): Promise<{ mapping: MappingReview; journals: JournalReview }> {
  const { client, config, aiDir, issues } = opts;
  const mapping = await reviewMappings({ client, mapPaths: config.maps, coaPath: config.coaPath, overridesPath: config.overridesPath, outDir: aiDir, issues });
  const journals = await reviewJournals({ client, adjustmentsPath: config.adjustmentsPath, inPlMonthlyPath: config.inPlMonthlyPath, summary: opts.summary, outDir: aiDir, issues });
  return { mapping, journals };
}
