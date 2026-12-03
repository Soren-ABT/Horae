import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedScale } from './lifecycle-scale/seed.mjs';
import { measureScale } from './lifecycle-scale/measure.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function options(args) {
  const value = (name, fallback) => {
    const index = args.indexOf(name);
    return index < 0 ? fallback : args[index + 1];
  };
  const numbers = (name, fallback) => String(value(name, fallback)).split(',').map(Number);
  const sizes = numbers('--sizes', '100,1000,10000');
  if (
    !sizes.length ||
    sizes.some((size) => !Number.isSafeInteger(size) || size < 1 || size > 50000)
  )
    throw Error('INVALID_SCALE_SIZES');
  const result = {
    sizes,
    axes: String(value('--axes', 'archive-growth,local-history')).split(','),
    samples: Number(value('--samples', '35')),
    probeSamples: Number(value('--probe-samples', '3')),
    warmups: Number(value('--warmups', '3')),
    burst: Number(value('--burst', '8')),
    output: resolve(
      root,
      value('--output', 'research/lifecycle-architecture-audit-20261110/l5-scale-results.json'),
    ),
    smoke: args.includes('--smoke'),
    navigationV2: args.includes('--navigation-v2'),
    keepData: args.includes('--keep-data'),
  };
  if (result.axes.some((axis) => !['archive-growth', 'local-history'].includes(axis)))
    throw Error('INVALID_SCALE_AXES');
  for (const key of ['samples', 'probeSamples', 'burst'])
    if (!Number.isSafeInteger(result[key]) || result[key] < 1 || result[key] > 200)
      throw Error(`INVALID_${key}`);
  if (!Number.isSafeInteger(result.warmups) || result.warmups < 0 || result.warmups > 20)
    throw Error('INVALID_WARMUPS');
  if (!result.output.endsWith('.json')) throw Error('JSON_OUTPUT_REQUIRED');
  return result;
}
function safeRemove(directory) {
  if (
    dirname(resolve(directory)) !== resolve(tmpdir()) ||
    !basename(directory).startsWith('horae-lifecycle-scale-')
  )
    throw Error('UNSAFE_SCALE_CLEANUP');
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const identity = (file) => ({
  file,
  sha256: createHash('sha256')
    .update(readFileSync(join(root, file)))
    .digest('hex'),
});
function save(output, report) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output + '.next', JSON.stringify(report, null, 2) + '\n');
  renameSync(output + '.next', output);
}
export async function runScale(args = process.argv.slice(2)) {
  const settings = options(args),
    report = {
      format: 1,
      status: 'running',
      capturedAt: new Date().toISOString(),
      purpose: settings.smoke
        ? 'instrumentation smoke; timings are not a performance baseline'
        : 'exclusive-window growth baseline',
      machine: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model,
        cpuCount: cpus().length,
        totalMemoryBytes: totalmem(),
      },
      settings,
      definitions: {
        clean:
          'Unmodified production KernelClient/Worker timings; probe preload is disabled in this Worker.',
        structure:
          'Test-only runtime observer, separate from clean timing. SQL/native timing includes native result construction and SQLite JS callbacks; JSON.parse counters measure decoded values, not every JS allocation.',
        bytes:
          'Actual result encoded by JSON UTF-8 and node:v8 serialize. These are payload measurements, not a claim of native Worker channel framing bytes.',
        queue:
          'sendToHandler includes IPC delivery, event-loop waiting and the Promise queue. promiseQueue is listener receipt to queue callback entry. Instrumented queue timings include observer overhead.',
        memory:
          'Worker heap is isolate-local; RSS is process-wide. Idle after-GC snapshots are labelled with whether GC was available; before/after samples are not allocation peaks.',
        authority:
          'Exact COUNT, task budget/operation/evidence ledgers and content-hash invalidation keep full-history semantics. Returned SQL rows do not measure SQLite rows scanned.',
      },
      scenarios: [],
    };
  try {
    for (const axis of settings.axes)
      for (const size of settings.sizes) {
        const directory = mkdtempSync(join(tmpdir(), 'horae-lifecycle-scale-'));
        try {
          const seed = seedScale(directory, axis, size);
          const clean = await measureScale(directory, seed, settings, false),
            structure = await measureScale(directory, seed, settings, true);
          report.scenarios.push({
            seed,
            clean,
            structure,
            ...(settings.keepData ? { directory } : {}),
          });
          save(settings.output, report);
          console.log(
            JSON.stringify({
              axis,
              size,
              userTaskP95Ms: clean.cases.find((row) => row.name === 'userTaskLatest').p95Ms,
              bootstrapP95Ms: clean.cases.find((row) => row.name === 'desktopBootstrap').p95Ms,
              decodedJson: structure.cases.find((row) => row.name === 'userTaskLatest').work
                .jsonParses[0],
            }),
          );
        } finally {
          if (!settings.keepData) safeRemove(directory);
        }
      }
    report.status = 'passed';
    report.completedAt = new Date().toISOString();
    const source = [
      'tools/lifecycle-scale.mjs',
      'tools/lifecycle-scale/seed.mjs',
      'tools/lifecycle-scale/probe.mjs',
      'tools/lifecycle-scale/measure.mjs',
      'packages/kernel/src/index.ts',
      'packages/kernel/src/worker.ts',
      'packages/kernel/src/engine.ts',
      'packages/kernel/src/desktop-read.ts',
      'packages/kernel/src/desktop-conversations.ts',
      'packages/kernel/src/navigation-query.ts',
      'packages/kernel/src/task-read-queries.ts',
      'packages/kernel/src/resource-catalog-read.ts',
      'packages/kernel/src/candidate-state.ts',
      'packages/storage/src/store.ts',
    ];
    report.source = source.map(identity);
    report.build = source
      .filter((file) => file.startsWith('packages/'))
      .map((file) => identity(`dist/${file.replace(/\.ts$/, '.js')}`));
    save(settings.output, report);
    console.log(
      JSON.stringify({
        status: report.status,
        scenarios: report.scenarios.length,
        output: settings.output,
      }),
    );
    return report;
  } catch (error) {
    report.status = 'failed';
    report.error = { name: error.name, message: error.message, stack: error.stack };
    save(settings.output, report);
    throw error;
  }
}
async function main() {
  if (process.argv.includes('--scale-child'))
    return runScale(process.argv.slice(2).filter((value) => value !== '--scale-child'));
  const child = spawn(
    process.execPath,
    [
      '--expose-gc',
      '--import',
      pathToFileURL(join(root, 'tools/lifecycle-scale/probe.mjs')).href,
      fileURLToPath(import.meta.url),
      '--scale-child',
      ...process.argv.slice(2),
    ],
    { cwd: root, stdio: 'inherit', windowsHide: true },
  );
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main();
