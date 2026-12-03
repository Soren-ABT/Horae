import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The preload bundle runs in a sandboxed context that can only resolve
 * `electron` and Node builtins. Every other runtime dependency has to be bundled,
 * and electron-vite marks `zod` external — so a value import from any module that
 * reaches `zod` produces a preload that fails at load time with
 * `module not found: zod`.
 *
 * The failure mode is nasty: nothing fails to build, no unit test fails (they run
 * in Node where `zod` resolves), and the only symptom is `window.horae` being
 * undefined in a real window. That is exactly what happened when the event
 * channel was added, so the rule is now enforced here rather than remembered.
 */

const ROOT = process.cwd();
const PRELOAD = join(ROOT, 'apps/desktop/src/preload/index.ts');
const CONTRACTS = join(ROOT, 'packages/contracts/src');

/** Modules the sandboxed preload is allowed to require at runtime. */
const SANDBOX_SAFE = new Set(['electron']);

interface ImportRecord {
  source: string;
  typeOnly: boolean;
}

function importsOf(source: string): ImportRecord[] {
  const records: ImportRecord[] = [];
  // `import type {...} from 'x'` / `import type X from 'x'` are erased at build time.
  for (const match of source.matchAll(/import\s+type\s+[^;]*?from\s+'([^']+)'/g))
    records.push({ source: match[1]!, typeOnly: true });
  // Any other static import keeps its module at runtime.
  for (const match of source.matchAll(/import\s+(?!type\b)[^;]*?from\s+'([^']+)'/g))
    records.push({ source: match[1]!, typeOnly: false });
  return records;
}

describe('preload runtime boundary', () => {
  it('imports only type-only symbols from schema modules', () => {
    const preload = readFileSync(PRELOAD, 'utf8');
    const offenders = importsOf(preload)
      .filter((record) => !record.typeOnly)
      .map((record) => record.source)
      .filter((source) => !SANDBOX_SAFE.has(source) && !source.startsWith('node:'))
      .filter((source) => !source.endsWith('/desktop-channels.js'));
    expect(offenders).toEqual([]);
  });

  it('keeps the channel module free of every import', () => {
    const channels = readFileSync(join(CONTRACTS, 'desktop-channels.ts'), 'utf8');
    // A single import here would put zod back into the preload bundle. Check the
    // import graph, not the word: the module's own comment explains the hazard.
    expect(channels).not.toMatch(/^\s*import\s/m);
    expect(channels).not.toMatch(/from\s+'zod'/);
    expect(importsOf(channels)).toEqual([]);
    for (const name of ['HORAE_INVOKE_CHANNEL', 'HORAE_CHANGED_CHANNEL', 'HORAE_EVENT_CHANNEL'])
      expect(channels).toContain(`export const ${name}`);
  });

  it('keeps the event schema module out of the preload graph', () => {
    // Named for clarity: the events module imports `zod` directly, so a value
    // import of it from the preload is always a load-time failure.
    const events = readFileSync(join(CONTRACTS, 'desktop-events.ts'), 'utf8');
    expect(events).toContain("from 'zod'");
    const preload = readFileSync(PRELOAD, 'utf8');
    for (const record of importsOf(preload))
      if (record.source.endsWith('/desktop-events.js')) expect(record.typeOnly).toBe(true);
  });
});
