import { t } from '../../i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import type { KnowledgeDocument } from '../../../../../../packages/contracts/src/knowledge.js';
import {
  KnowledgePdfPageSchema,
  type KnowledgePdfPage,
} from '../../../../../../packages/contracts/src/pdf-api.js';
import { type KnowledgeReaderProps, failureText } from './knowledge-reader-types.js';
import { useReaderPages } from './reader-pages.js';
export type PdfReaderBodyProps = KnowledgeReaderProps & {
  document: Extract<KnowledgeDocument, { mediaType: 'application/pdf' }>;
  initialPageIndex?: number;
};
export function usePdfReaderBodyController({
  document: source,
  collectionId,
  generationHash,
  scope,
  initialPageIndex = 0,
}: PdfReaderBodyProps) {
  const initialPage =
    Number.isInteger(initialPageIndex) &&
    initialPageIndex >= 0 &&
    initialPageIndex < source.origin.pageCount
      ? initialPageIndex
      : 0;
  const [pageIndex, setPageIndex] = useState(initialPage);
  const [pageInput, setPageInput] = useState(String(initialPage + 1));
  const [mode, setMode] = useState<'page' | 'text'>('page');
  const [page, setPage] = useState<KnowledgePdfPage | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  const pages = useReaderPages<KnowledgePdfPage>(scope, 2);
  const tabs = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    let active = true;
    setPage(null);
    setError('');
    setImageFailed(false);
    void pages
      .read(pageIndex, async () => {
        const raw = await window.horae.getKnowledgePdfPage({
          collectionId,
          generationHash,
          documentId: source.id,
          scope,
          pageIndex,
        });
        const result = KnowledgePdfPageSchema.parse(raw);
        if (
          result.collectionId !== collectionId ||
          result.generationHash !== generationHash ||
          result.documentId !== source.id ||
          result.originalHash !== source.origin.originalHash ||
          result.extractionHash !== source.origin.extractionHash ||
          result.pageIndex !== pageIndex ||
          result.pageCount !== source.origin.pageCount ||
          result.textRange.startBytes > result.textRange.endBytes ||
          result.textRange.endBytes > source.size ||
          (result.extractionStatus === 'EXTRACTED'
            ? !result.textRange.textArtifactHash
            : result.textRange.textArtifactHash !== null ||
              result.textRange.startBytes !== result.textRange.endBytes)
        )
          throw new Error(t('PDF 原页与已保存来源不一致。'));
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
  }, [pageIndex, retry, pages]);
  const current = page?.pageIndex === pageIndex ? page : null;
  const goToPage = (next: number) => {
    if (!Number.isInteger(next) || next < 0 || next >= source.origin.pageCount) {
      setPageInput(String(pageIndex + 1));
      return;
    }
    setPageIndex(next);
    setPageInput(String(next + 1));
  };
  const coverage = source.origin.coverage;
  return {
    source,
    collectionId,
    generationHash,
    scope,
    pageIndex,
    pageInput,
    setPageInput,
    mode,
    setMode,
    error,
    retryPage: () => {
      pages.invalidate();
      setRetry((value) => value + 1);
    },
    imageFailed,
    setImageFailed,
    tabs,
    id,
    current,
    goToPage,
    coverage,
  };
}
