import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const dest = resolve('apps/desktop/out/renderer/preview');
mkdirSync(dest, { recursive: true });
cpSync('apps/desktop/src/preview', dest, { recursive: true });
for (const [entry, directory] of [
  ['@silurus/ooxml/docx', 'office'],
  ['@silurus/ooxml-legacy-office/doc', 'legacy'],
]) {
  const dist = dirname(require.resolve(entry));
  cpSync(dist, join(dest, directory), {
    recursive: true,
    filter: (path) =>
      basename(path) !== 'types' && !path.endsWith('.map') && !path.endsWith('.d.ts'),
  });
  // The shipped ESM workers also import the companion package. Worker modules
  // resolve URLs directly and do not inherit a document import map.
  for (const file of readdirSync(join(dest, directory)).filter((name) => /\.m?js$/.test(name))) {
    const path = join(dest, directory, file),
      source = readFileSync(path, 'utf8');
    const linked = source.replace(
      /\b(from\s*|import\(\s*)(["'])(@silurus\/ooxml(?:\/internal\/companion)?)\2/g,
      (_match, prefix, quote, specifier) =>
        prefix +
        quote +
        (directory === 'office' ? './' : '../office/') +
        basename(require.resolve(specifier)) +
        quote,
    );
    if (linked !== source) writeFileSync(path, linked);
  }
  for (const notice of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    if (existsSync(resolve(dist, '..', notice)))
      cpSync(resolve(dist, '..', notice), join(dest, directory, notice));
  }
}
const ole = dirname(require.resolve('@christophervr/ole2'));
cpSync(ole, join(dest, 'ole2'), {
  recursive: true,
  filter: (path) => !path.endsWith('.map') && !path.endsWith('.d.ts'),
});
for (const file of ['LICENSE', 'NOTICE']) cpSync(join(ole, '..', file), join(dest, 'ole2', file));
const pdf = dirname(require.resolve('pdfjs-dist/package.json'));
for (const file of [
  'build/pdf.min.mjs',
  'build/pdf.worker.min.mjs',
  'cmaps',
  'standard_fonts',
  'wasm',
  'iccs',
  'LICENSE',
]) {
  cpSync(join(pdf, file), join(dest, 'pdf', file), { recursive: true });
}
