import { mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from '../packages/storage/src/index.js';
import { ContextReadingAuthority } from '../packages/kernel/src/context-reading.js';
import type { DocumentReading } from '../packages/contracts/src/context-reading.js';

const envs: Array<{ store: Store; dir: string }> = [];
afterEach(() => {
  for (const { store, dir } of envs.splice(0)) {
    store.close();
    if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('horae-reading-'))
      throw Error('CLEANUP_PATH');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
describe('document reading delivery and analysis', () => {
  it.each([true, false])(
    'merges overlap after settlement without granting missing PDF pages (textComplete=%s)',
    (allPagesHaveText) => {
      const dir = mkdtempSync(join(tmpdir(), 'horae-reading-'));
      const store = openStore(dir);
      envs.push({ store, dir });
      const reading = new ContextReadingAuthority(store);
      const artifactHash = 'a'.repeat(64);
      const page = (
        id: string,
        offsetBytes: number,
        lengthBytes: number,
        consumer = 'executor',
      ) => {
        store.putRecord('context-reading-consumer', id, { consumer, runId: 'run' });
        store.putRecord('runtime-context-view', id, {
          operationId: id,
          taskId: 'task',
          scopeId: null,
          authorizationVersion: 1,
          sources: [
            {
              id: 'document',
              kind: 'knowledge',
              artifactHash,
              offsetBytes,
              lengthBytes,
              exposure: 'CONTENT',
              document: {
                documentId: 'document',
                collectionId: 'library',
                generationHash: 'b'.repeat(64),
                totalBytes: 100,
                allPagesHaveText,
              },
            },
          ],
        });
        store.putRecord('operation', id, { status: 'DISPATCHED' });
        reading.settle(id);
        return () => {
          store.putRecord('operation', id, { status: 'SUCCEEDED' });
          reading.settle(id);
        };
      };
      const first = page('first', 0, 60);
      expect(store.listRecords('context-reading')).toHaveLength(0);
      first();
      reading.analyze('first', [
        {
          artifactHash,
          offsetBytes: 0,
          lengthBytes: 60,
          status: 'ANALYZED',
          note: 'Read the first range',
        },
      ]);
      const second = page('second', 40, 60);
      second();
      second();
      reading.analyze('second', [
        {
          artifactHash,
          offsetBytes: 40,
          lengthBytes: 60,
          status: 'UNRESOLVED',
          note: 'Check the units',
        },
      ]);
      expect(store.listRecords<DocumentReading>('context-reading')[0]).toMatchObject({
        delivered: [[0, 100]],
        deliveredBytes: 100,
        coverageComplete: allPagesHaveText,
        analysisReportedComplete: false,
      });
      reading.analyze('second', [
        {
          artifactHash,
          offsetBytes: 40,
          lengthBytes: 60,
          status: 'ANALYZED',
          note: 'Units checked',
        },
      ]);
      expect(
        store.listRecords<DocumentReading>('context-reading')[0]?.analysisReportedComplete,
      ).toBe(allPagesHaveText);
      page('manager', 0, 10, 'context-manager')();
      expect(
        store
          .listRecords<DocumentReading>('context-reading')
          .find((r) => r.consumer === 'context-manager'),
      ).toMatchObject({
        deliveredBytes: 10,
        coverageComplete: false,
        analysisReportedComplete: false,
      });
    },
  );
});
