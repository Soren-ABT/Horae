// Self-contained regression suite. Historical comparison suites use external snapshots.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { strict as assert } from 'node:assert';

for (const [source, destination] of [
  ['LICENSE', 'dist/packages/notices/LICENSE'],
  ['NOTICE', 'dist/packages/notices/NOTICE'],
  ['THIRD_PARTY_NOTICES.md', 'dist/packages/notices/THIRD_PARTY_NOTICES.md'],
  [
    'packages/execution/src/vendor/LICENSE.moby-profiles',
    'dist/packages/notices/LICENSE.moby-profiles',
  ],
  [
    'packages/knowledge/resources/LICENSE.ieee-skills',
    'dist/packages/knowledge/resources/LICENSE.ieee-skills',
  ],
  [
    'packages/knowledge/resources/ieee-skills.json',
    'dist/packages/knowledge/resources/ieee-skills.json',
  ],
]) {
  const bytes = readFileSync(source);
  assert(
    bytes.length > 0 && bytes.equals(readFileSync(destination)),
    'Missing or stale resource: ' + destination,
  );
}

const suites = [
  'agent-md',
  'approval-kernel',
  'background-jobs',
  'browser-contracts',
  'browser-workspace',
  'budget-property',
  'compaction',
  'composer-delivery',
  'continuity-delivery',
  'desktop-session-goal',
  'file-delivery-guidance',
  'model-context-window',
  'model-safe-recovery',
  'native-admission-file-delivery',
  'native-conversation',
  'native-dialogue-text',
  'native-history-budget',
  'native-output-format',
  'native-reply-protocol',
  'native-report-instructions',
  'native-report-receipt',
  'native-text-tool-settlement',
  'native-write-interruption',
  'paper-workflow',
  'permission-state',
  'prepare-tex-engine',
  'provider-stream-integrity',
  'queued-input',
  'reasoning-directed-dialogue',
  'recovery',
  'sdk-event-stream',
  'stream-accounting',
  'stream-spool',
  'streaming-blocks',
  'streaming-markdown',
  'summary-delivery',
  'tool-lifecycle-continuity',
  'tool-recovery',
  'tool-recovery-settlement',
  'user-context-continuity',
  'verification',
  'workspace-edit-matching',
  'workspace-kernel',
  'workspace-publication-root-identity',
  'workspace-runner',
  'workspace-write-budget',
].map((name) => 'tests/' + name + '.test.ts');

// A missing filter would otherwise be silently ignored when other files still match.
for (const file of suites) assert(statSync(file).isFile(), 'Missing test suite: ' + file);
execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...suites], {
  stdio: 'inherit',
});
