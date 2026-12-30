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
  'attachment-knowledge-runtime',
  'background-jobs',
  'browser-contracts',
  'browser-workspace',
  'budget-property',
  'cluster-knowledge-mcp',
  'cluster-knowledge-recall',
  'collaboration-benchmark',
  'compaction',
  'composer-delivery',
  'context-knowledge-neighbors',
  'continuity-delivery',
  'desktop-session-goal',
  'external-mcp',
  'file-delivery-guidance',
  'knowledge',
  'knowledge-document-scope-mcp',
  'knowledge-embedding-provider',
  'knowledge-embedding-routing',
  'knowledge-fusion',
  'knowledge-index',
  'knowledge-kernel',
  'knowledge-library-content-ui',
  'knowledge-mcp',
  'knowledge-model-settings',
  'knowledge-postings-parity',
  'knowledge-postings-storage',
  'knowledge-producer-lifecycle',
  'knowledge-registry',
  'knowledge-reindex-cli',
  'knowledge-runner',
  'knowledge-vector-index',
  'lifecycle-harness',
  'loopback-http',
  'model-context-window',
  'model-resources',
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
  'p06-renderer-hooks',
  'paper-workflow',
  'pdf-knowledge',
  'pdf-knowledge-authority',
  'permission-state',
  'prepare-tex-engine',
  'production-layout',
  'provider-stream-integrity',
  'pty-sessions',
  'queued-input',
  'reasoning-directed-dialogue',
  'recovery',
  'requested-read',
  'sdk-event-stream',
  'stream-accounting',
  'stream-spool',
  'streaming-blocks',
  'streaming-markdown',
  'summary-delivery',
  'terminal-host',
  'terminal-shutdown',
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
execFileSync(process.execPath, ['--test', 'tools/knowledge-onnx/test/service.test.mjs'], {
  stdio: 'inherit',
});
execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...suites], {
  stdio: 'inherit',
});
