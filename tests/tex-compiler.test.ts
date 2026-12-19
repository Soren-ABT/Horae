import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TexEditor } from '../apps/desktop/src/main/tex-editor.js';
import { texRevisionInputs } from '../apps/desktop/src/main/tex-revision-inputs.js';
import { readTexSync } from '../apps/desktop/src/main/tex-synctex.js';
import { DocumentCommandSchema } from '../apps/desktop/src/shared/document-workbench.js';

const fake = vi.hoisted(() => ({
  runs: [] as Array<{ warm: boolean; section: string }>,
  options: [] as string[][],
  firstHeld: false,
  active: 0,
  highWater: 0,
}));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn(_exe: string, args: string[], options: { signal: AbortSignal }) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const input = args.at(-1)!;
    const stage = dirname(input);
    const out = args[args.indexOf('--outdir') + 1]!;
    const stem = basename(input, extname(input));
    const section = join(stage, 'section.tex');
    fake.options.push(args);
    fake.runs.push({
      warm: existsSync(join(stage, stem + '.aux')),
      section: existsSync(section) ? readFileSync(section, 'utf8') : '',
    });
    fake.highWater = Math.max(fake.highWater, ++fake.active);
    function finish(code: number) {
      fake.active--;
      child.emit('close', code);
    }
    if (fake.firstHeld && fake.runs.length === 1) {
      options.signal.addEventListener('abort', () => setTimeout(() => finish(1), 10));
    } else {
      setImmediate(() => {
        if (readFileSync(input, 'utf8').includes('bad draft')) {
          child.stderr.emit('data', Buffer.from('error: main.tex:3: invalid command'));
          finish(1);
          return;
        }
        writeFileSync(join(out, stem + '.pdf'), '%PDF-' + fake.runs.length);
        if (args.includes('--keep-intermediates'))
          writeFileSync(join(out, stem + '.aux'), '\\relax');
        if (args.includes('--synctex'))
          writeFileSync(
            join(out, stem + '.synctex.gz'),
            gzipSync(
              [
                'SyncTeX Version:1',
                'Input:1:' + input,
                'Content:',
                '{1',
                'g1,3:8799519,16341729',
                '}1',
                'Postamble:',
              ].join('\n'),
            ),
          );
        finish(0);
      });
    }
    return child;
  },
}));

let root: string;
let editor: TexEditor;
const source =
  '\\documentclass{article}\n\\begin{document}\nText. \\input{section}\n\\end{document}';
const compile = (text = source, force = false) =>
  editor.compile(
    { action: 'compile', session: null, editor: 'test', text, force, workMode: 'research' },
    join(root, 'main.tex'),
  );

beforeEach(() => {
  fake.runs = [];
  fake.options = [];
  fake.firstHeld = false;
  fake.active = fake.highWater = 0;
  root = mkdtempSync(join(tmpdir(), 'horae-tex-test-'));
  writeFileSync(join(root, 'section.tex'), 'first');
  editor = new TexEditor('fake-engine', { getRevisionFile: vi.fn() });
});
afterEach(async () => {
  await editor.cancel();
  rmSync(root, { recursive: true, force: true });
});

describe('LaTeX editor build lifecycle', () => {
  it('keeps SyncTeX, cached builds and intermediates specific to Metis', async () => {
    const command = { action: 'compile', session: null, editor: 'test', text: source } as const;
    const path = join(root, 'main.tex');
    const first = await compile();
    expect(first).toMatchObject({ sync: [{ page: 1, line: 3 }] });
    expect(await compile()).toEqual(first);
    const pdf = editor.pdfPath!;
    for (const mode of ['general', 'coding', 'reasoning', null] as const) {
      const request = mode ? { ...command, workMode: mode } : command;
      for (let i = 0; i < 2; i++) {
        const result = await editor.compile(request, path);
        expect(result).toMatchObject({ type: 'compiled' });
        expect(result).not.toHaveProperty('sync');
      }
    }
    expect(existsSync(pdf)).toBe(false);
    expect(await compile()).toMatchObject({ sync: [{ page: 1, line: 3 }] });
    expect(fake.runs).toHaveLength(10);
    expect(fake.runs.every((run) => !run.warm)).toBe(true);
    for (const [i, options] of fake.options.entries()) {
      expect(options.includes('--synctex')).toBe(i === 0 || i === 9);
      expect(options.includes('--keep-intermediates')).toBe(i === 0 || i === 9);
      expect(options).toContain('--untrusted');
    }
  });

  it('accepts existing work modes and old compile requests only', () => {
    const request = { action: 'compile', session: null, editor: crypto.randomUUID(), text: source };
    expect(DocumentCommandSchema.safeParse(request).success).toBe(true);
    for (const workMode of ['coding', 'research', 'reasoning', 'general'])
      expect(DocumentCommandSchema.safeParse({ ...request, workMode }).success).toBe(true);
    expect(DocumentCommandSchema.safeParse({ ...request, workMode: 'unknown' }).success).toBe(
      false,
    );
  });

  it('reuses exact builds, invalidates changed dependencies and preserves a good export through errors', async () => {
    const initial = await compile();
    const firstPdf = editor.pdfPath!;
    expect(initial).toMatchObject({ type: 'compiled', pdf: new TextEncoder().encode('%PDF-1') });
    expect(await compile()).toEqual(initial);
    expect(fake.runs).toHaveLength(1);
    const changed = source.replace('\\input', 'Updated. \\input');
    await compile(changed);
    expect(fake.runs[1]).toEqual({ warm: true, section: 'first' });
    expect(existsSync(firstPdf)).toBe(false);
    writeFileSync(join(root, 'section.tex'), 'other');
    await compile(changed);
    expect(fake.runs[2]).toEqual({ warm: false, section: 'other' });
    await compile(changed, true);
    expect(fake.runs[3]?.warm).toBe(false);
    const pdf = editor.pdfPath!;
    expect(await compile('bad draft')).toMatchObject({ type: 'error' });
    expect(editor.pdfPath).toBe(pdf);
    expect(readFileSync(pdf, 'utf8')).toBe('%PDF-4');
    await editor.cancel();
    expect(existsSync(pdf)).toBe(false);
  });

  it('waits for a superseded engine to exit and drops outdated queued edits', async () => {
    fake.firstHeld = true;
    const first = compile();
    await vi.waitFor(() => expect(fake.active).toBe(1));
    const middle = compile('middle');
    const latest = compile('latest');
    expect(await first).toBeNull();
    expect(await middle).toBeNull();
    expect(await latest).toMatchObject({ type: 'compiled' });
    expect(fake.runs).toHaveLength(2);
    expect(fake.highWater).toBe(1);
  });

  it('rechecks access before reusing revision pages and never shares them across revisions', async () => {
    const ref = { taskId: 'task', revisionHash: '1'.repeat(64), path: 'notes/main.tex' };
    const signal = new AbortController().signal;
    const getRevisionFile = vi.fn(async ({ path }: { path: string }) => ({
      missing: !path.endsWith('section.tex'),
      fileBytes: 3,
      text: 'abc',
      nextOffsetBytes: null,
    }));
    const api = { getRevisionFile: getRevisionFile as never };
    let cache = texRevisionInputs(ref, api);
    await cache.read('article.cls', signal);
    await cache.read('section.tex', signal);
    cache = texRevisionInputs(ref, api, cache.cache);
    await cache.read('article.cls', signal);
    expect(await cache.read('section.tex', signal)).toEqual(Buffer.from('abc'));
    expect(getRevisionFile).toHaveBeenCalledTimes(3);
    const updated = texRevisionInputs({ ...ref, revisionHash: '2'.repeat(64) }, api, cache.cache);
    await updated.read('article.cls', signal);
    await updated.read('section.tex', signal);
    expect(getRevisionFile).toHaveBeenCalledTimes(5);
    const uncached = texRevisionInputs(ref, api, null);
    await uncached.read('section.tex', signal);
    await uncached.read('section.tex', signal);
    expect(getRevisionFile).toHaveBeenCalledTimes(7);
    expect(uncached.cache).toBeUndefined();
  });
});

describe('research PDF anchors', () => {
  it('maps scaled points to PDF.js units, skips included files and synthetic end markers', async () => {
    const path = join(root, 'main.synctex.gz');
    const input = join(root, 'main.tex');
    const records = [
      'SyncTeX Version:1',
      'Input:1:' + input,
      'Input:2:' + join(root, 'chapter', 'main.tex'),
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{2',
      '[1,4:4736287,46220575:26673152,41484288,0',
      'g1,3:8799519,16341729',
      'g1,3:8800000,16341729',
      'g2,3:19223044,17824167',
      'g1,4:2000000,19203112',
      'g1,99:5000000,24203112',
      '}2',
      'Postamble:',
    ];
    writeFileSync(path, gzipSync(records.join('\n')));
    const points = await readTexSync(path, input, source, new AbortController().signal);
    expect(points).toHaveLength(1);
    expect(points![0]).toMatchObject({ page: 2, line: 3 });
    expect(points![0]!.y).toBeCloseTo(248.42341, 3);
    expect(points![0]!.x).toBeCloseTo(133.76836, 3);
  });

  it('locates equation content when the engine reports a closing delimiter or a single line', async () => {
    const path = join(root, 'paper.synctex.gz');
    const input = join(root, 'paper.tex');
    const text = [
      '\\begin{equation}',
      'a=b+c',
      '\\end{equation}',
      '\\begin{equation}x=y\\end{equation}',
    ].join('\n');
    writeFileSync(
      path,
      gzipSync(
        [
          'SyncTeX Version:1',
          'Input:1:' + input,
          'Content:',
          '{1',
          'x1,3:8799519,16341729',
          'x1,4:8799519,17933814',
          '}1',
          'Postamble:',
        ].join('\n'),
      ),
    );
    const points = await readTexSync(path, input, text, new AbortController().signal);
    expect(points?.map(({ line }) => line)).toEqual([2, 4]);
  });

  it('falls back on malformed or absent sidecars without swallowing cancellation', async () => {
    const input = join(root, 'main.tex'),
      path = join(root, 'main.synctex.gz');
    const controller = new AbortController();
    const read = () => readTexSync(path, input, source, controller.signal);
    expect(await read()).toBeUndefined();
    writeFileSync(path, 'bad gzip');
    expect(await read()).toBeUndefined();
    writeFileSync(path, gzipSync('x'.repeat(100_000)));
    expect(await read()).toBeUndefined();
    controller.abort();
    await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
  });
});
