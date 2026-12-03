import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
const folder = 'research/lifecycle-architecture-audit-20261110';
const target = join(folder, 'p05-p08-baseline-build');
const identity = JSON.parse(readFileSync(join(folder, 'p01-p04-verified-identity.json'), 'utf8'));
for (const file of identity.builds) {
  const bytes = readFileSync(file.path);
  if (
    bytes.length !== file.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== file.sha256
  )
    throw Error(`BASELINE_BUILD_CHANGED:${file.path}`);
}
if (existsSync(target)) throw Error('BASELINE_ALREADY_ARCHIVED');
mkdirSync(target, { recursive: true });
cpSync('dist', join(target, 'dist'), { recursive: true });
const report = {
  format: 1,
  recordedAt: new Date().toISOString(),
  status: 'P01_P04_BUILD_VERIFIED_AND_ARCHIVED',
  sourceIdentity: join(folder, 'p01-p04-frozen-source.json').replaceAll('\\', '/'),
  buildIdentity: join(folder, 'p01-p04-verified-identity.json').replaceAll('\\', '/'),
  archive: target.replaceAll('\\', '/'),
  files: identity.builds.filter((file) => file.path.startsWith('dist/')),
  note: 'Existing P01–P04 final build; no new build. Other desktop artifacts were verified but are not copied here.',
};
writeFileSync(join(folder, 'p05-p08-baseline-build.json'), JSON.stringify(report, null, 2) + '\n');
const protocol = {
  format: 1,
  recordedAt: report.recordedAt,
  purpose: 'P07 same-seed two-axis clean RPC and separate structural work comparison',
  baseline: 'p05-p08-baseline-build.json',
  command:
    'node tools/lifecycle-scale.mjs --sizes 100,1000,10000 --samples 35 --probe-samples 3 --warmups 3 --burst 8 --output <phase-output>',
  seed: 'tools/lifecycle-scale/seed.mjs, deterministic scale-active and archive identifiers; no external model calls',
  axes: ['archive-growth', 'local-history'],
  sizes: [100, 1000, 10000],
  samples: 35,
  probeSamples: 3,
  warmups: 3,
  burst: 8,
  execution:
    'Baseline and candidate run separately without full tests, build, soak or real model measurements; identical seed and sample count. Timings include process scheduling variation.',
  goals: {
    authority:
      'Exact complete operation/budget/evidence ledgers, UNKNOWN, late results, accepted evidence and legacy cursor invalidation preserved; no truncation or cross-RPC task cache.',
    structure:
      'Full user DTO: at most two full operation-ledger materializations per call; eliminate per-operation model-result lookups and repeated full turn history reads. Selected desktop: no completed-operation JSON materialization outside last 20 turns.',
    localHistory:
      'At 1000 and 10000 history, userTaskLatest clean p95 at least 40% below baseline; report all sizes, raw samples, bytes and queue delay even if goal fails.',
    navigation:
      'Retain exact legacy v1 catalog hash semantics and invalidation. A versioned revision cursor may optimize new callers only with synchronous rollback-safe revision projection, old-db backfill and authoritative rebuild tests.',
    regression:
      'Investigate any same-case p95 >20% regression and >5 ms absolute increase; do not alter goals after measurement.',
    limits:
      'Full authority budget aggregation remains O(task operations); arbitrary substring search exact total may scan metadata. Returned row count is not SQLite scanned rows.',
  },
};
writeFileSync(join(folder, 'p07-read-protocol.json'), JSON.stringify(protocol, null, 2) + '\n');
console.log(
  JSON.stringify({
    verifiedBuildFiles: identity.builds.length,
    archivedDistFiles: report.files.length,
    archive: resolve(root, target),
    protocol: 'p07-read-protocol.json',
  }),
);
