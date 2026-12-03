import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  HistoryImportReportSchema,
  HistorySourceInputSchema,
  type HistoryImportReport,
} from '../../contracts/src/history-import.js';
import { normalizeHistory } from './history-normalize.js';
import { restoreTextSession, type TranscriptRestorePorts } from './session-transfer.js';

const key = z.strictObject({ taskId: IdentifierSchema });

export class HistoryImportAuthority {
  constructor(
    private readonly ports: TranscriptRestorePorts,
    private readonly write: <T>(action: () => T) => T,
  ) {}

  add(raw: unknown): HistoryImportReport {
    const input = HistorySourceInputSchema.parse(raw);
    const { store, artifacts } = this.ports;
    const taskId = input.sessionId ?? input.requestId;
    const fingerprint = createHash('sha256').update(canonicalJson(input)).digest('hex');
    return this.write(() => {
      const prior = store.getRecord<HistoryImportReport>('history-import', taskId);
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          throw new HoraeError(
            'HISTORY_IMPORT_CONFLICT',
            'The same session ID already binds a different import',
          );
        return prior;
      }
      if (store.getRecord('task', taskId))
        throw new HoraeError('HISTORY_IMPORT_CONFLICT', 'Choose a new session ID');
      const original = artifacts.read(input.originalHash, input.bytes);
      if (original.length !== input.bytes)
        throw new HoraeError(
          'HISTORY_SOURCE_CHANGED',
          'History bytes differ from the staged original',
        );
      const normalized = normalizeHistory(artifacts, original, input.format);
      restoreTextSession(this.ports, input, {
        goal: normalized.goal,
        mode: 'general',
        messages: normalized.messages,
      });
      const report = HistoryImportReportSchema.parse({
        sessionId: taskId,
        originalHash: input.originalHash,
        originalBytes: original.length,
        fingerprint,
        createdAt: new Date().toISOString(),
        ...normalized.report,
      });
      store.putRecord('history-import', taskId, report);
      store.appendEvent({
        taskId,
        type: 'ExternalHistoryImported',
        payload: {
          sourceFormat: report.sourceFormat,
          originalHash: report.originalHash,
          importedMessages: report.importedMessages,
          state: report.state,
        },
      });
      return report;
    });
  }

  get(raw: unknown): HistoryImportReport {
    const { taskId } = key.parse(raw);
    const report = this.ports.store.getRecord<HistoryImportReport>('history-import', taskId);
    if (!report)
      throw new HoraeError('HISTORY_IMPORT_NOT_FOUND', 'This session has no imported source');
    return report;
  }

  attachment(raw: unknown) {
    const { taskId, attachmentId } = key.extend({ attachmentId: IdentifierSchema }).parse(raw);
    const report = this.get({ taskId });
    const asset = report.attachments.find(({ id }) => id === attachmentId);
    if (!asset)
      throw new HoraeError(
        'HISTORY_ATTACHMENT_NOT_FOUND',
        'Attachment is unavailable in this imported session',
      );
    return asset;
  }
}
