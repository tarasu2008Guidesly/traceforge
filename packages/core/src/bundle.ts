import { describeFailure, failureTitle } from './fingerprint.js';
import { curlScript, jiraMarkdown, testwhisperCase } from './generate/text.js';
import { playwrightApiTest, playwrightUiTest } from './generate/playwright.js';
import type { Har } from './har.js';
import { buildReplayPlan } from './replay.js';
import type { Trace } from './types.js';

/** Everything TraceForge writes for one bug, as file name -> content. */
export function buildBugBundle(trace: Trace, maskedHar?: Har): Record<string, string> {
  const f = describeFailure(trace);
  const files: Record<string, string> = {};
  const attachments = ['api.spec.ts', 'case.md', 'repro.sh'];
  if (maskedHar) attachments.push('mock.har');
  const ui = playwrightUiTest(trace);
  if (ui) attachments.push('ui.spec.ts');

  const jira = jiraMarkdown(trace, attachments);
  files['bug.md'] = `# ${jira.summary}\n\n${jira.description}\n`;
  files['api.spec.ts'] = playwrightApiTest(trace);
  if (ui) files['ui.spec.ts'] = ui;
  files['case.md'] = testwhisperCase(trace);
  files['repro.sh'] = curlScript(trace);
  if (maskedHar) files['mock.har'] = JSON.stringify(maskedHar, null, 2);
  files['trace.json'] = JSON.stringify(trace, null, 2);

  const plan = buildReplayPlan(trace);
  const envLines = [
    'TF_API_URL=   # Stage or Preview API, e.g. https://stage.example.com',
    'TF_ENV=staging',
    'TF_AUTH=      # optional: "Bearer <test user token>"',
    ...plan.slots.map((s) => `${s.env}=${s.fallback ?? ''}${s.fallback === null ? '   # required (masked in the customer trace)' : ''}`),
  ];
  files['.env.example'] = envLines.join('\n') + '\n';
  files['README.md'] = `# ${failureTitle(f, trace.siteDomain)}

Fingerprint \`${f.fingerprint}\` · captured on ${trace.origin} (${trace.environment}) · ${trace.masking.count} personal value(s) masked.

| File | What it is |
| --- | --- |
| bug.md | Jira-ready bug report |
| api.spec.ts | Playwright API test. Fails while the bug is there, passes when fixed |
${ui ? '| ui.spec.ts | Playwright UI test that repeats the clicks |\n' : ''}| case.md | testwhisper plain-English test case |
| repro.sh | cURL commands for the failing call |
${maskedHar ? '| mock.har | Masked API responses for `page.routeFromHAR()` |\n' : ''}| trace.json | The masked trace |

Check the fix without writing any code:

\`\`\`bash
npx traceforge verify . --api https://stage.example.com
\`\`\`
`;
  return files;
}
