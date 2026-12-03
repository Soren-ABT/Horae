import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const root = resolve(process.cwd());
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : (process.argv[index + 1] ?? fallback);
};
const output = resolve(root, option('--out', '.cache/evidence/inventory.json'));
const directories = ['apps', 'packages', 'tests', 'scripts', 'evals', 'native/host/src'];
const standalone = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'vitest.config.ts',
  'playwright.config.ts',
  'README.md',
];
const skipped = new Set(['node_modules', 'dist', 'out', 'target', '.cache', '.git']);

function walk(current, collected) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue;
    const path = join(current, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Symlink in inventory scope: ' + path);
    if (entry.isDirectory()) walk(path, collected);
    else if (entry.isFile()) collected.push(path);
  }
}

const paths = [];
for (const directory of directories) {
  const absolute = resolve(root, directory);
  try {
    if (!lstatSync(absolute).isDirectory()) continue;
  } catch {
    continue;
  }
  walk(absolute, paths);
}
for (const name of standalone) paths.push(resolve(root, name));

const files = paths
  .map((absolute) => {
    const bytes = readFileSync(absolute);
    return {
      path: relative(root, absolute).split(sep).join('/'),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  })
  .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

const inventory = {
  generatedAt: new Date().toISOString(),
  scope: [...directories, ...standalone],
  count: files.length,
  totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  files,
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(inventory, null, 2) + '\n');
console.log(
  JSON.stringify({ output, count: inventory.count, totalBytes: inventory.totalBytes }, null, 2),
);
