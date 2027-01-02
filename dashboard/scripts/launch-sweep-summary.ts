/**
 * Print the launch sweep's results as a Markdown table, and exit non-zero when
 * a launch customers use is broken or something was left running.
 *
 *   npm run test:launch-sweep:summary              # every result in e2e/.launch-sweep
 *   npm run test:launch-sweep:summary -- <runId>   # one run
 */
import { appendFileSync } from 'node:fs';

import { resolveCanaryQaEmail } from '../e2e/canary-qa/config';
import {
  appendMissingSweepLedgerEntries,
  readResults,
  sanitizeSweepLedgerText,
  sweepMarkdown,
  sweepVerdict,
} from '../e2e/launch-sweep/result';

function resolveSummarySensitiveValues(): string[] {
  const values = new Set<string>();
  const addEmail = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    values.add(trimmed);
    values.add(encodeURIComponent(trimmed));
  };
  try {
    addEmail(resolveCanaryQaEmail());
  } catch {
    // QA email file may be absent in offline/local summary runs.
  }
  addEmail(process.env.CANARY_QA_EMAIL);
  addEmail(process.env.LAUNCH_SWEEP_CERTIFICATION_EMAIL);
  addEmail(process.env.CERTIFICATION_ACCOUNT_EMAIL);
  const serviceRoleKey = process.env.LAUNCH_SWEEP_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (serviceRoleKey) values.add(serviceRoleKey);
  return [...values];
}

const outDir = process.env.LAUNCH_SWEEP_OUT_DIR?.trim() || 'e2e/.launch-sweep';
const ledgerPath = process.env.LAUNCH_SWEEP_LEDGER_PATH?.trim() || '';
const all = readResults(outDir);
// Default to the newest run, so older runs in the same folder don't mix in.
const latest = [...all].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.runId;
const runId = process.argv[2] || process.env.LAUNCH_SWEEP_RUN_ID || latest;
const results = all.filter((row) => !runId || row.runId === runId);
const sensitiveValues = resolveSummarySensitiveValues();
if (ledgerPath && results.length > 0) {
  try {
    appendMissingSweepLedgerEntries(ledgerPath, results, { sensitiveValues });
  } catch (err) {
    const safeErr = sanitizeSweepLedgerText(
      err instanceof Error ? err.message : String(err),
      sensitiveValues,
    );
    process.stderr.write(`[launch-sweep-summary] failed to append ledger entries: ${safeErr}\n`);
  }
}
const markdown = sweepMarkdown(results, sensitiveValues);
process.stdout.write(markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);

const verdict = sweepVerdict(results);
if (results.length === 0 || !verdict.ok) process.exit(1);
