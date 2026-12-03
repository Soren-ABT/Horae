import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  HISTORY_UPLOAD_BYTES,
  HistoryFormatSchema,
} from '../../../packages/contracts/src/history-import.js';
import { sessionClient } from './session-client.js';

export async function runHistoryCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      format: { type: 'string' },
      session: { type: 'string' },
      model: { type: 'string' },
      'request-id': { type: 'string' },
      output: { type: 'string' },
    },
  });
  const [action, target, id, ...rest] = positionals;
  if (!target || rest.length) throw new Error('Use history import|report|asset.');
  const api = sessionClient(values.server);
  if (action === 'report' && !id) return api.historyReport(target);
  if (action === 'asset' && id) {
    const result = await api.historyAttachment(target, id);
    if (!values.output || !result.dataBase64) return result;
    const file = resolve(values.output);
    await writeFile(file, Buffer.from(result.dataBase64, 'base64'), { flag: 'wx' });
    return { attachment: result.attachment, file };
  }
  if (action === 'import' && !id) {
    const status = await stat(target);
    if (!status.isFile() || !status.size || status.size > HISTORY_UPLOAD_BYTES)
      throw new Error('Expected a history file up to 16 MiB.');
    const bytes = await readFile(target);
    if (bytes.length !== status.size) throw new Error('History file changed during reading.');
    return api.importHistory({
      requestId: values['request-id'] ?? randomUUID(),
      data: bytes.toString('base64'),
      format: HistoryFormatSchema.parse(values.format ?? 'auto'),
      ...(values.session ? { sessionId: values.session } : {}),
      ...(values.model ? { modelEntryId: values.model } : {}),
    });
  }
  throw new Error('Use history import|report|asset.');
}
