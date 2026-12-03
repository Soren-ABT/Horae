import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const root = resolve(process.cwd());
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : (process.argv[index + 1] ?? fallback);
};
const assetsRoot = resolve(root, option('--assets', 'research/implementation-assets'));
const skipped = new Set(['node_modules', '.cache', '.git']);

function manifests(directory, collected) {
  if (!existsSync(directory)) return collected;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) manifests(path, collected);
    else if (entry.name === 'manifest.json') collected.push(path);
  }
  return collected;
}

function contained(base, target) {
  const path = relative(base, target);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return false;
  return true;
}

const failures = [];
const legacy = [];
let verifiedBatches = 0;
let verifiedEntries = 0;
for (const path of manifests(assetsRoot, []).sort()) {
  const bytes = readFileSync(path);
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    failures.push({ manifest: relative(root, path), reason: 'invalid JSON' });
    continue;
  }
  if (manifest.schemaVersion !== 2) {
    legacy.push(relative(root, path));
    continue;
  }
  verifiedBatches += 1;
  const directory = dirname(path);
  for (const entry of manifest.entries ?? []) {
    verifiedEntries += 1;
    const target = resolve(directory, entry.archive);
    if (!contained(directory, target)) {
      failures.push({ manifest: manifest.batch, archive: entry.archive, reason: 'escapes batch' });
      continue;
    }
    if (!existsSync(target)) {
      failures.push({ manifest: manifest.batch, archive: entry.archive, reason: 'missing' });
      continue;
    }
    if (lstatSync(target).isSymbolicLink()) {
      failures.push({ manifest: manifest.batch, archive: entry.archive, reason: 'symlink' });
      continue;
    }
    const actual = readFileSync(target);
    const digest = createHash('sha256').update(actual).digest('hex');
    if (digest !== entry.sha256)
      failures.push({
        manifest: manifest.batch,
        archive: entry.archive,
        reason: 'sha256 mismatch',
      });
    else if (actual.length !== entry.bytes)
      failures.push({ manifest: manifest.batch, archive: entry.archive, reason: 'byte mismatch' });
  }
}

const summary = { verifiedBatches, verifiedEntries, legacySkipped: legacy.length, failures };
console.log(JSON.stringify(summary, null, 2));
if (failures.length) process.exitCode = 1;
