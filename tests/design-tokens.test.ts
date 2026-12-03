import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `design/tokens.css` is declared as the single source for colour, type, spacing
 * and motion, and every component stylesheet is supposed to reference it.
 *
 * Two silent failures made that claim untrue in practice:
 *
 * 1. nothing imported `tokens.css`, so all 40 variables used by
 *    `design/primitives.css` resolved to nothing — the shared Button/Field
 *    primitives rendered without colour or border;
 * 2. `var(--muted)` referenced a name that no file ever defined and gave no
 *    fallback, so `color` fell back to `inherit` in five stylesheets.
 *
 * Neither is a build error, so this test is the only thing that catches them.
 */

const RENDERER = join(process.cwd(), 'apps/desktop/src/renderer');
const TOKENS = join(RENDERER, 'design/tokens.css');
/** Variables written onto the document element from TypeScript. */
const RUNTIME_DECLARATION = /'--[a-z][a-z0-9-]*'/g;

function walk(directory: string, extension: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...walk(full, extension));
    else if (extname(entry) === extension) found.push(full);
  }
  return found;
}

/** `var(--a)` with no fallback is the only form that can break silently. */
function unresolvedReferences(css: string): string[] {
  const names: string[] = [];
  for (const match of css.matchAll(/var\(\s*--([a-z0-9-]+)\s*\)/g)) names.push(`--${match[1]}`);
  return names;
}

function declarations(css: string): Set<string> {
  const names = new Set<string>();
  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:/g)) names.add(match[1]!);
  return names;
}

const tokenCss = readFileSync(TOKENS, 'utf8');
const defined = declarations(tokenCss);
const runtimeProvided = new Set<string>();
for (const file of [...walk(RENDERER, '.tsx'), ...walk(RENDERER, '.ts')])
  for (const match of readFileSync(file, 'utf8').matchAll(RUNTIME_DECLARATION))
    runtimeProvided.add(match[0].slice(1, -1));

describe('design tokens', () => {
  it('imports the token sheet from the renderer entry before other styles', () => {
    const app = readFileSync(join(RENDERER, 'app.tsx'), 'utf8');
    expect(app).toContain("import './design/tokens.css';");
    // Order matters for readability, not for the cascade: tokens must come first.
    expect(app.indexOf("'./design/tokens.css'")).toBeLessThan(app.indexOf("'./styles.css'"));
  });

  it('defines the colour, spacing, radius and motion vocabulary the primitives use', () => {
    for (const name of [
      '--canvas',
      '--surface',
      '--line',
      '--text',
      '--text-muted',
      '--accent',
      '--danger',
      '--radius-md',
      '--space-2',
      '--font-sans',
      '--motion-base',
      '--z-dialog',
    ])
      expect(defined.has(name)).toBe(true);
  });

  it('leaves no component stylesheet referencing an undefined variable', () => {
    const offences: string[] = [];
    for (const file of walk(RENDERER, '.css')) {
      if (file === TOKENS) continue;
      const css = readFileSync(file, 'utf8');
      const local = declarations(css);
      for (const name of new Set(unresolvedReferences(css))) {
        if (defined.has(name) || local.has(name) || runtimeProvided.has(name)) continue;
        offences.push(`${relative(RENDERER, file)} -> ${name}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it('no longer uses the undefined --muted alias', () => {
    for (const file of walk(RENDERER, '.css'))
      expect(readFileSync(file, 'utf8')).not.toContain('var(--muted)');
  });
});
