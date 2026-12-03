import type { Store, ArtifactStore } from '../../packages/storage/src/index.js';
import type { HistoryImportReport } from '../../packages/contracts/src/history-import.js';
import { retainHistoryMedia } from '../../packages/kernel/src/history-media.js';

export const fixtureJpeg = [
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/',
  '2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAFAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z',
].join('');

export function addDialogueImage(e: { store: Store; artifacts: ArtifactStore; taskId: string }) {
  const attachment = retainHistoryMedia(
    e.artifacts,
    { mimeType: 'image/jpeg', data: fixtureJpeg, reference: null },
    { id: 'fixture-media', row: { line: 1, item: {} } } as Parameters<typeof retainHistoryMedia>[2],
    null,
    0,
  );
  const original = e.artifacts.put('Offline import receipt fixture.');
  e.store.putRecord('history-import', e.taskId, {
    sessionId: e.taskId,
    sourceFormat: 'claude-code',
    compression: 'none',
    sourceId: null,
    originalHash: original.hash,
    originalBytes: original.size,
    fingerprint: original.hash,
    createdAt: new Date().toISOString(),
    state: 'COMPLETE',
    lines: 1,
    importedMessages: 0,
    invalidLines: [],
    invalidCount: 0,
    offBranch: 0,
    omittedMessages: 0,
    omittedToolBlocks: 0,
    omittedPrivateBlocks: 0,
    missingParents: 0,
    omittedAttachments: 0,
    attachments: [attachment],
  } satisfies HistoryImportReport);
  return attachment;
}
