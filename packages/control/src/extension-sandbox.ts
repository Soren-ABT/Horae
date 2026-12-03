import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  nativeExecutable,
  prepareNativeSandbox,
  type NativeSandbox,
} from '../../host/src/native-sandbox.js';
import { readPluginPackage } from '../../kernel/src/extensions.js';
import type { ArtifactStore } from '../../storage/src/index.js';

const PREFIX = 'horae-extension-';
const LAUNCHER = `import { readFile } from 'node:fs/promises';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { module, input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const path = 'bundle/' + module;
await readFile(path);
const entry = await import(new URL('./' + path.split('/').map(encodeURIComponent).join('/'), import.meta.url));
if (typeof entry.default !== 'function') throw new Error('PLUGIN_HANDLER_MISSING');
const result = await entry.default(input);
if (result === undefined) throw new Error('PLUGIN_RESULT_MISSING');
process.stdout.write(JSON.stringify({ result }));`;

export async function executeExtension(
  artifacts: Pick<ArtifactStore, 'read'>,
  source: { packageHash: string; module: string },
  input: unknown,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  options.signal?.throwIfAborted();
  const pkg = readPluginPackage(artifacts, source.packageHash);
  return executeIsolatedModule(pkg.files, source.module, input, options);
}

export async function executeIsolatedModule(
  files: Record<string, string>,
  module: string,
  input: unknown,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  options.signal?.throwIfAborted();
  if (!Object.hasOwn(files, module))
    throw new HoraeError('PLUGIN_HANDLER_MISSING', 'The locked extension module is missing');
  const stdin = canonicalJson({ module, input });
  if (Buffer.byteLength(stdin) > 384 * 1024)
    throw new HoraeError('PLUGIN_INPUT_LIMIT', 'The extension request exceeds its byte limit');
  const runtimeSource = await nativeExecutable('node');
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, PREFIX));
  let sandbox: NativeSandbox | undefined;
  try {
    const workspace = join(directory, 'workspace');
    const temporary = join(directory, 'tmp');
    const runtime = join(directory, 'runtime');
    await Promise.all([workspace, temporary, runtime].map((path) => mkdir(path)));
    sandbox = await prepareNativeSandbox({
      directory,
      workspace,
      temporary,
      runtime,
      writable: false,
    });
    await writeFile(join(workspace, 'runner.mjs'), LAUNCHER, { flag: 'wx' });
    for (const [path, content] of Object.entries(files)) {
      options.signal?.throwIfAborted();
      const target = join(workspace, 'bundle', path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { flag: 'wx' });
    }
    const { outcome, launched } = await sandbox.run(
      {
        exe: runtimeSource,
        cwd: workspace,
        argv: [
          runtimeSource,
          '--max-old-space-size=64',
          '--disable-proto=throw',
          '--preserve-symlinks',
          '--preserve-symlinks-main',
          'runner.mjs',
        ],
        env: {},
        timeoutMs: options.timeoutMs,
        maxOutputBytes: 256 * 1024,
        stdin,
      },
      options.signal,
    );
    if (outcome.timedOut)
      throw new HoraeError('PLUGIN_TIMED_OUT', 'The isolated extension exceeded its deadline');
    if (!launched || outcome.exitCode !== 0 || outcome.spawnError || outcome.truncated)
      throw new HoraeError('PLUGIN_EXECUTION_FAILED', 'The isolated extension failed');
    const output = JSON.parse(outcome.stdout);
    if (!output || typeof output !== 'object' || !Object.hasOwn(output, 'result'))
      throw new HoraeError('PLUGIN_RESULT_INVALID', 'The extension returned an invalid result');
    return output.result;
  } finally {
    try {
      await sandbox?.close();
    } finally {
      const resolved = await realpath(directory).catch(() => null);
      if (resolved && dirname(resolved) === parent && basename(resolved).startsWith(PREFIX))
        await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
