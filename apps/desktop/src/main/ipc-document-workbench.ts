import { app, dialog, type BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  documentKind,
  documentKinds,
  MAX_DOCUMENT_BYTES,
  MAX_TEX_BYTES,
  type DocumentReply,
} from '../shared/document-workbench.js';
import { TexEditor } from './tex-editor.js';
import type { DesktopController, MainHandlers } from './ipc-types.js';
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
async function boundedFile(path: string, limit: number) {
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    if (size > limit) throw new Error('文件超出预览大小限制。');
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const result = await file.read(data, offset, size - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset !== size || (await file.stat()).size !== size)
      throw new Error('文件正在被其他程序修改，请重新打开。');
    return data;
  } finally {
    await file.close();
  }
}
export function documentHandlers(
  window: BrowserWindow,
  api: Pick<DesktopController, 'getRevisionFile'>,
): MainHandlers<'documentWorkbench'> {
  const sessions = new Map<string, string>(),
    editors = new Map<string, TexEditor>(),
    writing = new Set<string>();
  const clear = () => {
    for (const editor of editors.values()) void editor.cancel();
    editors.clear();
    sessions.clear();
  };
  window.once('closed', clear);
  window.webContents.on('did-start-navigation', (_e, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) clear();
  });
  const engine = join(
    app.isPackaged ? process.resourcesPath : resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    'tex',
    process.platform === 'win32' ? 'tectonic.exe' : 'tectonic',
  );
  const get = (id: string) => {
    const path = sessions.get(id);
    if (!path) throw new Error('请重新打开源文件。');
    return path;
  };
  return {
    documentWorkbench: async ({ args }): Promise<DocumentReply> => {
      switch (args.action) {
        case 'open': {
          const extensions =
            args.family === 'latex' ? ['tex'] : documentKinds.filter((k) => k !== 'tex');
          const pick = await dialog.showOpenDialog(window, {
            title: args.family === 'latex' ? '打开 LaTeX 源文件' : '打开文档',
            properties: ['openFile', 'dontAddToRecent'],
            filters: [
              {
                name: args.family === 'latex' ? 'LaTeX' : 'PDF、Word、PowerPoint、Excel',
                extensions,
              },
            ],
          });
          if (pick.canceled || !pick.filePaths[0]) return null;
          const path = await realpath(pick.filePaths[0]),
            kind = documentKind(path);
          if (!kind || !extensions.some((ext) => ext === kind))
            throw new Error('不支持这个文件格式。');
          const bytes = await boundedFile(
              path,
              kind === 'tex' ? MAX_TEX_BYTES : MAX_DOCUMENT_BYTES,
            ),
            session = randomUUID();
          if (kind !== 'tex') {
            return {
              type: 'file',
              kind,
              name: basename(path),
              session,
              data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            };
          }
          const data = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          sessions.set(session, path);
          return {
            type: 'file',
            kind,
            name: basename(path),
            session,
            hash: hash(bytes),
            data,
          };
        }
        case 'release':
          sessions.delete(args.session);
          return null;
        case 'cancel': {
          const editor = editors.get(args.editor);
          editors.delete(args.editor);
          await editor?.cancel();
          return null;
        }
        case 'save': {
          const bytes = Buffer.from(args.text);
          if (bytes.length > MAX_TEX_BYTES) throw new Error('源文件超过大小限制。');
          let path = args.session ? get(args.session) : null;
          if (!path) {
            const pick = await dialog.showSaveDialog(window, {
              defaultPath: 'main.tex',
              filters: [{ name: 'LaTeX', extensions: ['tex'] }],
            });
            if (pick.canceled || !pick.filePath) return null;
            path = resolve(pick.filePath);
          }
          if (documentKind(path) !== 'tex') throw new Error('请保存为 .tex 文件。');
          if (writing.has(path)) throw new Error('文件正在保存。');
          writing.add(path);
          const tmp = join(dirname(path), '.horae-' + randomUUID() + '.tmp');
          try {
            if (args.session && hash(await boundedFile(path, MAX_TEX_BYTES)) !== args.expected)
              throw new Error('磁盘上的源文件已更改。请另存为，或重新打开。');
            const mode = await stat(path)
              .then((s) => s.mode)
              .catch(() => 0o600);
            await writeFile(tmp, bytes, { flag: 'wx', mode });
            await rename(tmp, path);
            const session = args.session ?? randomUUID();
            sessions.set(session, path);
            return { type: 'saved', session, name: basename(path), hash: hash(bytes) };
          } finally {
            writing.delete(path);
            await rm(tmp, { force: true });
          }
        }
        case 'compile': {
          const path = args.session ? get(args.session) : null;
          const editor = editors.get(args.editor) ?? new TexEditor(engine, api);
          editors.set(args.editor, editor);
          return editor.compile(args, path);
        }
        case 'export': {
          const pdfPath = editors.get(args.editor)?.pdfPath;
          if (!pdfPath) throw new Error('请先编译 PDF。');
          const file = await open(pdfPath, 'r');
          try {
            const pick = await dialog.showSaveDialog(window, {
              defaultPath: 'main.pdf',
              filters: [{ name: 'PDF', extensions: ['pdf'] }],
            });
            if (!pick.canceled && pick.filePath)
              await pipeline(file.createReadStream(), createWriteStream(pick.filePath));
            return null;
          } finally {
            await file.close();
          }
        }
      }
    },
  };
}
