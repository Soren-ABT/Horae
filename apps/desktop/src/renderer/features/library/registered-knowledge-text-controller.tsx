import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import {
  KnowledgeDocumentTextPageSchema,
  type KnowledgeDocumentTextPage,
} from '../../../../../../packages/contracts/src/pdf-api.js';
import { type KnowledgeReaderProps, failureText } from './knowledge-reader-types.js';
import { useReaderPages } from './reader-pages.js';
import type { LibraryMatch } from './library-match.js';
export type RegisteredTextBodyProps = KnowledgeReaderProps & {
  pageIndex?: number;
  startBytes?: number;
  match?: LibraryMatch;
  onPdfPage?: (pageIndex: number) => void;
};
export function useRegisteredTextBodyController({
  document: source,
  collectionId,
  generationHash,
  scope,
  pageIndex,
  startBytes = 0,
  match,
  onPdfPage,
}: RegisteredTextBodyProps) {
  const [offsets, setOffsets] = useState([startBytes]);
  const offsetBytes = offsets.at(-1)!;
  const [page, setPage] = useState<KnowledgeDocumentTextPage | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const chunks = useReaderPages<KnowledgeDocumentTextPage>(scope, 4);
  useEffect(() => {
    let active = true;
    setPage(null);
    setError('');
    void chunks
      .read(offsetBytes, async () => {
        const raw = await window.horae.getKnowledgeDocumentTextPage({
          collectionId,
          generationHash,
          documentId: source.id,
          scope,
          offsetBytes,
          maxBytes: 16384,
          ...(pageIndex !== undefined ? { pageIndex } : {}),
        });
        const result = KnowledgeDocumentTextPageSchema.parse(raw);
        if (
          result.collectionId !== collectionId ||
          result.generationHash !== generationHash ||
          result.documentId !== source.id ||
          result.artifactHash !== source.artifactHash ||
          result.totalBytes !== source.size ||
          result.offsetBytes !== offsetBytes ||
          new TextEncoder().encode(result.content).byteLength !== result.bytesRead ||
          result.offsetBytes + result.bytesRead > result.totalBytes ||
          (result.nextOffsetBytes !== null &&
            (result.bytesRead === 0 ||
              result.nextOffsetBytes !== result.offsetBytes + result.bytesRead)) ||
          (source.mediaType === 'application/pdf' &&
            (result.origin?.originalHash !== source.origin.originalHash ||
              result.origin.extractionHash !== source.origin.extractionHash))
        )
          throw new Error(t('资料文本与已保存来源或分页范围不一致。'));
        return result;
      })
      .then((result) => {
        if (active && result) setPage(result);
      })
      .catch((failure: unknown) => {
        if (active) setError(failureText(failure));
      });
    return () => {
      active = false;
    };
  }, [offsetBytes, retry, chunks]);
  const current = page?.offsetBytes === offsetBytes ? page : null;
  const pages = [...new Set(current?.pdfSpans?.map((span) => span.pageIndex) ?? [])];
  return {
    source,
    generationHash,
    pageIndex,
    onPdfPage,
    offsets,
    match,
    setOffsets,
    offsetBytes,
    error,
    setRetry,
    current,
    pages,
  };
}
