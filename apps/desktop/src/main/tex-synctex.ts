import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import type { TexSyncPoint } from '../shared/document-workbench.js';

// Tectonic emits TeX scaled points. PDF.js uses 72 points per inch at scale 1.
const scaledPoint = 72 / (72.27 * 65536);
const maxPoints = 12_000;

function lineMap(source: string) {
  const lines = source.split(/\r\n?|\n/, 100_000);
  const mapped = new Uint32Array(lines.length + 1);
  for (let line = 1; line <= lines.length; line++) {
    const content = lines[line - 1]!.trim();
    if (!content || /^(?:%|\\(?:newpage|clearpage|end\{document\}))/u.test(content)) continue;
    if (/^\\(?:begin|input|include)\s*\{[^}]*\}\s*(?:%.*)?$/.test(content)) continue;
    // XeTeX may tag an entire display with its closing delimiter.
    const closing = /^\\(?:\]|end\{(?:equation|displaymath)\*?\})\s*(?:%.*)?$/.test(content);
    mapped[line] = closing && mapped[line - 1] ? line - 1 : line;
  }
  return mapped;
}

function syncReader(input: string, source: string) {
  const lines = lineMap(source);
  const points: TexSyncPoint[] = [];
  let tag = '',
    page = 0,
    unit = 1,
    magnification = 1000,
    xOffset = 0,
    yOffset = 0;
  let complete = false;
  let kern = false;
  function accept(record: string) {
    if (record.startsWith('Input:')) {
      const match = /^Input:(\d+):(.+)$/.exec(record);
      if (match && !relative(input, resolve(dirname(input), match[2]!))) tag = match[1]!;
      return;
    }
    if (record === 'Postamble:') complete = true;
    if (record[0] === '{') {
      page = Number(record.slice(1));
      return;
    }
    if (record[0] === '}') page = 0;
    if (!page) {
      if (record.startsWith('Unit:')) unit = Number(record.slice(5));
      if (record.startsWith('Magnification:')) magnification = Number(record.slice(14));
      if (record.startsWith('X Offset:')) xOffset = Number(record.slice(9));
      if (record.startsWith('Y Offset:')) yOffset = Number(record.slice(9));
      return;
    }
    if (!tag || points.length >= maxPoints || !Number.isSafeInteger(page) || page < 1) return;
    // Parent boxes often point at the *next* paragraph, or a page break.
    // Prefer glue, indentation and math positions from the active file.
    const afterKern = kern;
    kern = record[0] === 'k';
    if (kern || (afterKern && record[0] === 'g')) return;
    const match = /^[ghx$](\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::|$)/.exec(record);
    if (!match || match[1] !== tag) return;
    const line = lines[Number(match[2])];
    if (!line) return;
    const scale = (scaledPoint * unit * magnification) / 1000;
    const x = (Number(match[3]) + xOffset) * scale;
    const y = (Number(match[4]) + yOffset) * scale;
    if (!(x >= 0 && y >= 0 && x < 100_000 && y < 100_000)) return;
    // Keep several anchors per long row, not a JS object for every word.
    const last = points.at(-1);
    if (
      last &&
      last.line === line &&
      last.page === page &&
      Math.abs(last.y - y) < 3 &&
      Math.abs(last.x - x) < 55
    )
      return;
    points.push({ page, line, x, y });
  }
  return { accept, result: () => (complete && points.length ? points : undefined) };
}

/** A missing, malformed or oversized sidecar must never prevent a valid preview. */
export async function readTexSync(
  path: string,
  input: string,
  source: string,
  signal: AbortSignal,
) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return;
    const reader = syncReader(input, source);
    await pipeline(
      createReadStream(path),
      createGunzip(),
      async (chunks: AsyncIterable<Buffer>) => {
        const decoder = new StringDecoder('utf8');
        let carry = '',
          size = 0;
        for await (const chunk of chunks) {
          size += chunk.byteLength;
          if (size > 16 * 1024 * 1024) throw new Error('SyncTeX output exceeds limit');
          const records = (carry + decoder.write(chunk)).split(/\r?\n/);
          carry = records.pop()!;
          if (carry.length > 8192) throw new Error('Invalid SyncTeX record');
          for (const record of records) reader.accept(record);
        }
        reader.accept(carry + decoder.end());
      },
      { signal },
    );
    return reader.result();
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
