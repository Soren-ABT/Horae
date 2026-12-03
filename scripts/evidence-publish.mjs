import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const root = resolve(process.cwd());
const assetsRoot = resolve(root, 'research/implementation-assets');
const MAX_BATCH_BYTES = 50 * 1024 * 1024;
const option = (name) => {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error('Required option: ' + name);
  return process.argv[index + 1];
};

function contained(base, target) {
  const path = relative(base, target);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path))
    throw new Error('Path escapes its base: ' + target);
  return path;
}

function files(directory) {
  const collected = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Symlink in evidence input: ' + path);
    if (entry.isDirectory()) collected.push(...files(path));
    else if (entry.isFile()) collected.push(path);
  }
  return collected;
}

const batch = option('--batch');
const date = option('--date');
const specPath = resolve(option('--spec'));
if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(batch)) throw new Error('Invalid batch slug');
if (!/^\d{8}$/.test(date)) throw new Error('Invalid batch date');
contained(root, specPath);
const destination = resolve(assetsRoot, batch + '-' + date);
contained(assetsRoot, destination);
if (existsSync(destination)) throw new Error('Evidence batch already published: ' + destination);

const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const includes = Array.isArray(spec.include) ? spec.include : [];
if (!includes.length) throw new Error('Evidence spec has no include entries');
const planned = new Map();
for (const item of includes) {
  const from = resolve(root, item.from);
  contained(root, from);
  if (contained(root, from).startsWith('research' + sep) || from.startsWith(assetsRoot + sep))
    throw new Error('Evidence input must live outside research/implementation-assets');
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) throw new Error('Symlink in evidence input: ' + from);
  const sourceFiles = stat.isDirectory() ? files(from) : [from];
  const base = stat.isDirectory() ? from : dirname(from);
  for (const file of sourceFiles) {
    const name = relative(base, file).split(sep).join('/');
    const archive = stat.isDirectory() ? item.to + '/' + name : item.to;
    if (planned.has(archive)) throw new Error('Duplicate archive path: ' + archive);
    planned.set(archive, file);
  }
}

const ordered = [...planned.keys()].sort();
const entries = [];
let totalBytes = 0;
mkdirSync(destination, { recursive: true });
for (const archive of ordered) {
  const source = planned.get(archive);
  const target = resolve(destination, archive);
  contained(destination, target);
  const bytes = readFileSync(source);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  if (createHash('sha256').update(readFileSync(target)).digest('hex') !== sha256)
    throw new Error('Evidence copy mismatch: ' + archive);
  totalBytes += bytes.length;
  entries.push({
    source: relative(root, source).split(sep).join('/'),
    archive,
    bytes: bytes.length,
    sha256,
  });
}
if (totalBytes > MAX_BATCH_BYTES)
  throw new Error('Evidence batch exceeds ' + MAX_BATCH_BYTES + ' bytes: ' + totalBytes);

const specCopy = resolve(destination, 'spec.json');
copyFileSync(specPath, specCopy);
const specBytes = readFileSync(specCopy);
entries.push({
  source: relative(root, specPath).split(sep).join('/'),
  archive: 'spec.json',
  bytes: specBytes.length,
  sha256: createHash('sha256').update(specBytes).digest('hex'),
});
totalBytes += specBytes.length;

const manifest = {
  schemaVersion: 2,
  batch: batch + '-' + date,
  archivedAt: new Date().toISOString(),
  sourceScope: spec.sourceScope ?? null,
  referenceScope: spec.referenceScope ?? null,
  limitations: Array.isArray(spec.limitations) ? spec.limitations : [],
  entryCount: entries.length,
  totalBytes,
  entries,
};
writeFileSync(resolve(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  JSON.stringify({ batch: manifest.batch, entries: entries.length, totalBytes }, null, 2),
);
