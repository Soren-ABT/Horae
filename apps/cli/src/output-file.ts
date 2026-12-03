import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';

/** Replace output only after all bytes have been written, flushed and closed. */
export async function publish(path: string, content: string | ReadableStream<Uint8Array>) {
  const target = resolve(path);
  const temporary = `${target}.horae-${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      if (typeof content === 'string') await file.writeFile(content);
      else {
        const stream = Readable.fromWeb(content as Parameters<typeof Readable.fromWeb>[0]);
        for await (const chunk of stream) await file.writeFile(chunk);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
