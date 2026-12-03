#!/usr/bin/env node
/**
 * Layer boundary check for the desktop renderer.
 *
 *   app  →  features  →  ui / lib
 *
 * Rules:
 *   1. renderer/ui/* may not import renderer/features/* or renderer/app/*
 *   2. renderer/features/<a>/* may not import renderer/features/<b>/*
 *
 * Run with --strict to fail the build; without it the script only reports.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';

const root = resolve('apps/desktop/src/renderer');
const strict = process.argv.includes('--strict');
const violations = [];

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else if (/\.(ts|tsx)$/.test(entry)) files.push(full);
  }
  return files;
}

function layerOf(file) {
  const rel = relative(root, file).split('\\').join('/');
  if (rel.startsWith('ui/')) return { kind: 'ui' };
  if (rel.startsWith('features/')) return { kind: 'features', name: rel.split('/')[1] };
  if (rel.startsWith('app/')) return { kind: 'app' };
  return { kind: 'other' };
}

for (const file of walk(root)) {
  const from = layerOf(file);
  if (from.kind !== 'ui' && from.kind !== 'features') continue;
  const source = readFileSync(file, 'utf8');
  const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.')) continue;
    const target = resolve(dirname(file), specifier);
    const to = layerOf(target);
    const where = relative(root, file);
    if (from.kind === 'ui' && (to.kind === 'features' || to.kind === 'app')) {
      violations.push(where + ' → ' + specifier + ' (ui 不得依赖 ' + to.kind + ')');
    }
    if (from.kind === 'features' && to.kind === 'features' && to.name !== from.name) {
      violations.push(where + ' → ' + specifier + ' (feature 之间不得互相依赖)');
    }
  }
}

if (violations.length === 0) {
  console.log('import boundaries: ok');
  process.exit(0);
}
console.error('import boundaries: ' + violations.length + ' violation(s)');
for (const item of violations) console.error('  - ' + item);
process.exit(strict ? 1 : 0);
