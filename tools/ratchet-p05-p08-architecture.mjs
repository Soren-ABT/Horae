import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { analyzeModule, forbiddenDependency } from '../scripts/check-architecture.mjs';

const root = process.cwd();
const baselinePath = 'scripts/architecture-baseline.json';
const before = JSON.parse(readFileSync(baselinePath, 'utf8'));
const skip = new Set(['node_modules', 'out', 'dist', 'vendor', 'target']);
function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink() || skip.has(entry.name)) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : /\.(ts|tsx)$/.test(path) ? [path] : [];
  });
}
const shapes = {},
  edges = new Set(),
  failures = [];
for (const path of ['packages', 'apps'].flatMap(files)) {
  const file = relative(root, resolve(path)).replaceAll('\\', '/');
  const bytes = readFileSync(path);
  const info = analyzeModule(bytes.toString(), file);
  shapes[file] = {
    lines: info.lines,
    maxFunction: info.maxFunction,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const budget = before.shapes[file] ?? { lines: 800, maxFunction: 150 };
  if (info.lines > budget.lines || info.maxFunction > budget.maxFunction)
    failures.push({ file, actual: shapes[file], budget });
  for (const specifier of info.imports) {
    if (!specifier.startsWith('.')) continue;
    const target = relative(root, resolve(dirname(path), specifier)).replaceAll('\\', '/');
    if (forbiddenDependency(file, target)) edges.add(`${file} -> ${target}`);
  }
}
if (failures.length || edges.size)
  throw Error(JSON.stringify({ failures, forbiddenEdges: [...edges] }));
const after = structuredClone(before);
after.exceptions = [];
let lowered = 0;
for (const [file, actual] of Object.entries(shapes)) {
  const previous = after.shapes[file];
  if (!previous) continue; // New modules keep the global 800/150 rule, without an exception.
  const next = {
    lines: Math.min(previous.lines, Math.max(800, actual.lines)),
    maxFunction: Math.min(previous.maxFunction, Math.max(150, actual.maxFunction)),
  };
  if (next.lines < previous.lines || next.maxFunction < previous.maxFunction) lowered++;
  after.shapes[file] = next;
}
const output = 'research/lifecycle-architecture-audit-20261110/p05-p08-source-shapes.json';
writeFileSync(
  output,
  JSON.stringify(
    {
      capturedAt: new Date().toISOString(),
      productionFiles: Object.keys(shapes).length,
      filesOver800: Object.values(shapes).filter((s) => s.lines > 800).length,
      filesWithFunctionOver150: Object.values(shapes).filter((s) => s.maxFunction > 150).length,
      forbiddenDependencies: [...edges],
      loweredCeilings: lowered,
      shapes,
    },
    null,
    2,
  ) + '\n',
);
if (process.argv.includes('--write'))
  writeFileSync(baselinePath, JSON.stringify(after, null, 2) + '\n');
console.log(
  JSON.stringify({
    productionFiles: Object.keys(shapes).length,
    forbiddenDependencies: edges.size,
    loweredCeilings: lowered,
    wroteBaseline: process.argv.includes('--write'),
    output,
  }),
);
