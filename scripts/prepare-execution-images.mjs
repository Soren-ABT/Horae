import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { CONTROL_HASH, registrySchema } from '../dist/packages/execution/src/artifact-profile.js';
import { EXECUTION_ENVIRONMENT } from '../dist/packages/contracts/src/execution.js';

const run = promisify(execFile),
  root = fileURLToPath(new URL('..', import.meta.url));
const option = process.argv.indexOf('--data-dir');
if (option < 0 || !process.argv[option + 1])
  throw new Error('Pass --data-dir with the Horae runtime data directory');
const dataDir = resolve(process.argv[option + 1]);
await mkdir(dataDir, { recursive: true });
const docker = async (args) =>
  (await run('docker', args, { maxBuffer: 4 * 1048576, windowsHide: true })).stdout.trim();
const info = JSON.parse(await docker(['info', '--format', '{{json .}}']));
if (info.OSType !== 'linux') throw new Error('Docker Linux engine is required');
const controls = join(root, 'packages/execution/src/control');
const keeper = await readFile(join(controls, 'keeper.c')),
  collector = await readFile(join(controls, 'collector.mjs'));
if (
  createHash('sha256')
    .update(Buffer.concat([keeper, Buffer.from([0]), collector]))
    .digest('hex') !== CONTROL_HASH
)
  throw new Error('Build first: control sources differ from the compiled runtime');
const bases = [];
for (const source of [
  EXECUTION_ENVIRONMENT.imageDigest,
  'docker.io/library/python:3.13-bookworm',
]) {
  console.log(`Preparing official base ${source}`);
  await docker(['pull', '--platform', 'linux/amd64', source]);
  const [image] = JSON.parse(await docker(['image', 'inspect', source]));
  if (image.Os !== 'linux' || image.Architecture !== 'amd64' || !image.RepoDigests?.length)
    throw new Error('Official base identity could not be frozen');
  bases.push(image.RepoDigests[0]);
}
const context = await mkdtemp(join(dataDir, 'execution-image-build-'));
await writeFile(join(context, 'keeper.c'), keeper);
await writeFile(join(context, 'collector.mjs'), collector);
await writeFile(
  join(context, 'Dockerfile'),
  `FROM ${bases[0]} AS node\nFROM ${bases[1]}\nCOPY --from=node /usr/local/bin/node /usr/local/bin/node\nCOPY keeper.c /opt/horae/keeper.c\nCOPY collector.mjs /opt/horae/collector.mjs\nRUN cc -O2 -Wall -Wextra -Werror /opt/horae/keeper.c -o /opt/horae/keeper && chmod 0555 /opt/horae/keeper && chmod 0444 /opt/horae/collector.mjs && node --version && python --version\nLABEL io.horae.control="${CONTROL_HASH}"\nUSER 1001:1001\nENTRYPOINT ["/opt/horae/keeper"]\n`,
);
const tag = `horae-execution:${CONTROL_HASH.slice(0, 16)}`;
console.log('Building fixed control image for Node and Python');
await docker(['build', '--network=none', '--platform', 'linux/amd64', '--tag', tag, context]);
const [image] = JSON.parse(await docker(['image', 'inspect', tag]));
if (
  image.Os !== 'linux' ||
  image.Architecture !== 'amd64' ||
  image.Config.Labels?.['io.horae.control'] !== CONTROL_HASH
)
  throw new Error('Built image verification failed');
const registry = registrySchema.parse({
  version: 1,
  environments: ['node-offline-artifacts-v2', 'python-offline-artifacts-v1'].map((profile) => ({
    id: profile,
    revision: 1,
    profile,
    imageDigest: image.Id,
    imageId: image.Id,
    controlHash: CONTROL_HASH,
    baseImages: bases,
  })),
});
const pending = join(dataDir, 'execution-environments.json.pending');
await writeFile(pending, JSON.stringify(registry, null, 2) + '\n');
await rename(pending, join(dataDir, 'execution-environments.json'));
console.log(
  `Registered ${image.Id}. Both Node and Python are available. Build inputs retained at ${context}`,
);
