// `npm run ai:review`: asks the configured model for mapping and journal suggestions.
// Needs AI_MODEL and OPENAI_API_KEY. Writes config/ai/*.json only. Never changes the consolidation.
import { IssuesLog } from '../issues.js';
import { runPipeline, DEFAULT_CONFIG } from '../pipeline.js';
import { createOpenAiClientFromEnv, type AiClient } from './client.js';
import { refreshAiReviews } from './refresh.js';

async function main(): Promise<number> {
  const issues = new IssuesLog();
  let client: AiClient;
  try {
    client = createOpenAiClientFromEnv(issues);
  } catch (e) {
    console.error(`AI review not run: ${(e as Error).message}`);
    return 1;
  }
  const { journals } = runPipeline(DEFAULT_CONFIG);
  const { mapping: m, journals: j } = await refreshAiReviews({ client, config: DEFAULT_CONFIG, summary: journals.summary, aiDir: 'config/ai', issues });
  console.log(`Mapping review (${m.model}): ${m.suggestions.length} suggestion(s), ${m.rejected.length} rejected → ${m.path}`);
  console.log(`Journal review (${j.model}): ${j.findings.length} finding(s), ${j.rejected.length} rejected → ${j.path}`);
  console.log(`  AI vs rules: agreed ${j.comparison.agreed.length}, AI-only concerns ${j.comparison.ai_only_concerns.length}, rules-only holds ${j.comparison.rules_only_holds.length}`);
  for (const i of issues.all()) console.log(`  ${i.action} ${i.code}: ${i.message}`);
  console.log('Suggestions only. Nothing was applied; review them and edit config/overrides.json to act.');
  return 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
