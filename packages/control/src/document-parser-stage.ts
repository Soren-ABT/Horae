import type { DocumentProcessIdentity } from '../../host/src/index.js';

export function recordPdfParserStage(
  handle: { processIdentity: DocumentProcessIdentity | null },
  mutate: (method: string, input: unknown) => Promise<unknown>,
  method: 'control.pdfImportParserStarted' | 'control.attachmentIntakeParserStarted',
  fence: { requestId: string; attemptId: string; ownerEpoch: number },
  index: number,
) {
  return async (
    identity: DocumentProcessIdentity,
    previousExitedIdentity: DocumentProcessIdentity | undefined,
  ) => {
    handle.processIdentity = identity;
    await mutate(method, {
      ...fence,
      index,
      identity,
      ...(previousExitedIdentity && { previousExitedIdentity }),
    });
  };
}
