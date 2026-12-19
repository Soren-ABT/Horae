import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdtemp,
  open,
  readFile,
  writeFile,
  rm,
  mkdir,
  realpath,
  rename,
  stat,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MAX_DOCUMENT_BYTES,
  MAX_TEX_BYTES,
  type TexSyncPoint,
} from '../shared/document-workbench.js';
import type { TexRevisionInputs } from './tex-revision-inputs.js';
import { readTexSync } from './tex-synctex.js';

export interface TexPreview {
  pdfPath: string;
  log: string;
  research?: {
    project: string;
    fingerprint: string;
    aux?: Buffer;
    sync?: TexSyncPoint[];
  };
}

export async function discardPreview(preview: TexPreview | undefined) {
  if (preview) await rm(preview.pdfPath, { force: true }).catch(() => {});
}

const inputs =
  /\\(input|include|subfile|includegraphics|bibliography|addbibresource|bibliographystyle|documentclass|usepackage|RequirePackage|LoadClass)(?:\s*\[[^\]]*\])*\s*\{([^{}]+)\}/gu;
const extensions: Record<string, string[]> = {
  input: ['', '.tex'],
  include: ['', '.tex'],
  subfile: ['', '.tex'],
  includegraphics: ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps'],
  bibliography: ['', '.bib'],
  addbibresource: ['', '.bib'],
  bibliographystyle: ['', '.bst'],
  documentclass: ['', '.cls'],
  LoadClass: ['', '.cls'],
  usepackage: ['', '.sty'],
  RequirePackage: ['', '.sty'],
};
async function stageInputs(
  root: string,
  stage: string,
  name: string,
  source: string,
  signal: AbortSignal,
  fingerprint: boolean,
  revision?: TexRevisionInputs,
) {
  const authorized = await realpath(root),
    seen = new Set([name]),
    missing = new Set<string>(),
    digest = fingerprint ? createHash('sha256') : undefined;
  let total = 0;
  let scratch: Buffer | undefined;
  const inside = (path: string) => {
    const rel = relative(authorized, path);
    return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  };
  async function stageLocal(candidate: string, target: string, limit: number, nested: boolean) {
    const path = await realpath(candidate).catch(() => null);
    if (!path || !inside(path)) return null;
    const info = await stat(path);
    if (!info.isFile()) return null;
    if (info.size > limit) throw new Error('LaTeX 项目依赖超过大小限制。');
    await mkdir(dirname(target), { recursive: true });
    if (nested) {
      const bytes = await readFile(path, { signal });
      if (bytes.length > limit) throw new Error('LaTeX 项目依赖超过大小限制。');
      await writeFile(target, bytes, { signal });
      return {
        size: bytes.length,
        hash: digest && createHash('sha256').update(bytes).digest('hex'),
        bytes,
      };
    }
    // The walk is serial. Reuse one bounded buffer across all figures and bibliography assets.
    let size = 0;
    const hash = digest && createHash('sha256');
    const input = await open(path, 'r');
    try {
      const output = await open(target, 'w');
      try {
        scratch ??= Buffer.allocUnsafe(128 * 1024);
        while (true) {
          signal.throwIfAborted();
          const { bytesRead } = await input.read(scratch);
          if (!bytesRead) break;
          size += bytesRead;
          if (size > limit) throw new Error('LaTeX 项目依赖超过大小限制。');
          const chunk = scratch.subarray(0, bytesRead);
          hash?.update(chunk);
          await output.writeFile(chunk, { signal });
        }
      } finally {
        await output.close();
      }
    } finally {
      await input.close();
    }
    return { size, hash: hash?.digest('hex'), bytes: null };
  }
  async function stageDependency(candidate: string, local: string, limit: number) {
    const target = join(stage, local);
    const nested = /\.(tex|sty|cls)$/i.test(local);
    if (!revision) return stageLocal(candidate, target, limit, nested);
    const bytes = await revision.read(local.split(sep).join('/'), signal);
    if (bytes === null) return null;
    if (bytes.length > limit) throw new Error('LaTeX 项目依赖超过大小限制。');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { signal });
    return {
      size: bytes.length,
      hash: digest && createHash('sha256').update(bytes).digest('hex'),
      bytes: nested ? bytes : null,
    };
  }
  async function collect(text: string, current: string) {
    const code = text.replace(/(?<!\\)%[^\r\n]*/g, '');
    for (const match of code.matchAll(inputs))
      for (const token of match[2]!.split(',')) {
        const part = token.trim();
        if (!part || isAbsolute(part) || /[\\\u0000-\u001f:$#]/u.test(part)) continue;
        let found = false;
        for (const base of new Set([authorized, resolve(authorized, dirname(current))])) {
          for (const suffix of extensions[match[1]!]!) {
            signal.throwIfAborted();
            const candidate = resolve(base, part + suffix);
            if (!inside(candidate)) continue;
            const local = relative(authorized, candidate);
            if (missing.has(local)) continue;
            if (seen.has(local)) {
              found = true;
              break;
            }
            const limit = Math.min(24 * 1024 * 1024, MAX_DOCUMENT_BYTES - total);
            const file = await stageDependency(candidate, local, limit);
            if (file === null) {
              missing.add(local);
              if (missing.size > 4096) throw new Error('LaTeX 项目引用的文件过多。');
              continue;
            }
            found = true;
            if (seen.size >= 192) throw new Error('LaTeX 项目依赖超过大小限制。');
            seen.add(local);
            total += file.size;
            digest?.update(JSON.stringify([local, file.hash]));
            if (file.bytes) await collect(file.bytes.toString('utf8'), local);
            break;
          }
          if (found) break;
        }
      }
  }
  await collect(source, name);
  return digest?.digest('hex');
}

const maxAuxBytes = 256 * 1024;

async function readAux(path: string) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size > maxAuxBytes) return undefined;
  const aux = await readFile(path);
  // A single aux file cannot represent an entire bibliography or multi-part build.
  if (aux.includes('\\bibdata') || aux.includes('\\@input') || aux.includes('\\abx@aux@'))
    return undefined;
  return aux;
}

export async function compileTex(
  engine: string,
  text: string,
  selected: string | null,
  signal: AbortSignal,
  revision?: TexRevisionInputs,
  research?: { previous: TexPreview | undefined },
) {
  signal.throwIfAborted();
  if (Buffer.byteLength(text) > MAX_TEX_BYTES) throw new Error('LaTeX 源文件超过 2 MiB。');
  const stage = await mkdtemp(join(tmpdir(), 'horae-tex-'));
  try {
    const name = selected ? basename(selected) : (revision?.name ?? 'main.tex');
    const dependencies =
      selected || revision
        ? await stageInputs(
            selected ? dirname(selected) : stage,
            stage,
            name,
            text,
            signal,
            !!research,
            revision,
          )
        : '';
    const previous = research?.previous;
    const project =
      research &&
      createHash('sha256')
        .update(JSON.stringify([selected ?? revision?.identity ?? name, dependencies]))
        .update(text.split('\\begin{document}', 1)[0]!)
        .digest('hex');
    const fingerprint = project && createHash('sha256').update(project).update(text).digest('hex');
    if (fingerprint && previous?.research?.fingerprint === fingerprint) {
      const pdf = await readFile(previous.pdfPath, { signal }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        },
      );
      if (pdf) return { type: 'compiled' as const, pdf, preview: previous };
    }
    const input = join(stage, name);
    await writeFile(input, text, { signal });
    const out = await mkdtemp(join(stage, 'output-'));
    const stem = basename(name, extname(name));
    const auxName = stem + '.aux';
    if (project && previous?.research?.project === project && previous.research.aux)
      await writeFile(join(stage, auxName), previous.research.aux, { signal });
    const stop = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
    stop.throwIfAborted();
    const { code, log } = await new Promise<{ code: number | null; log: string }>(
      (done, reject) => {
        const child = spawn(
          engine,
          [
            '-X',
            'compile',
            '--untrusted',
            ...(research ? ['--keep-intermediates', '--synctex'] : []),
            '--outdir',
            out,
            input,
          ],
          {
            cwd: stage,
            windowsHide: true,
            shell: false,
            signal: stop,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let log = '',
          failure: Error | undefined;
        const append = (value: Buffer) => {
          log = (log + value.toString()).slice(-32000);
        };
        child.stdout.on('data', append);
        child.stderr.on('data', append);
        child.once('error', (error) => {
          failure = error;
        });
        child.once('close', (code) => (failure ? reject(failure) : done({ code, log })));
      },
    );
    if (code !== 0) return { type: 'error' as const, log: log.trim() || '编译未生成 PDF。' };
    signal.throwIfAborted();
    const pdfPath = join(out, stem + '.pdf');
    if ((await stat(pdfPath)).size > MAX_DOCUMENT_BYTES)
      throw new Error('编译后的 PDF 超过预览大小限制。');
    const aux = research && (await readAux(join(out, auxName)));
    const sync =
      research && (await readTexSync(join(out, stem + '.synctex.gz'), input, text, signal));
    const pdf = await readFile(pdfPath, { signal });
    const preview: TexPreview = {
      pdfPath: join(tmpdir(), 'horae-tex-' + randomUUID() + '.pdf'),
      log,
      ...(project && fingerprint
        ? {
            research: {
              project,
              fingerprint,
              ...(aux ? { aux } : {}),
              ...(sync ? { sync } : {}),
            },
          }
        : {}),
    };
    // The engine wrote into a private stage. Keep that privacy in a shared POSIX temp directory.
    if (process.platform !== 'win32') await chmod(pdfPath, 0o600);
    await rename(pdfPath, preview.pdfPath);
    return { type: 'compiled' as const, pdf, preview };
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
