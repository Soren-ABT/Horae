import {
  usePdfReaderBodyController,
  type PdfReaderBodyProps,
} from './pdf-page-reader-controller.js';
import { PdfReaderBodyView } from './pdf-page-reader-view.js';
export { pdfPageStatusLabel } from './pdf-page-status.js';

import { type KnowledgeReaderProps, readerIdentity } from './knowledge-reader-types.js';

/** Human reading is separate from model grants and from evidence acceptance. */
export function PdfReader(props: KnowledgeReaderProps & { initialPageIndex?: number }) {
  if (props.document.mediaType !== 'application/pdf') return null;
  return (
    <PdfReaderBody
      key={JSON.stringify([readerIdentity(props), props.initialPageIndex])}
      {...props}
      document={props.document}
    />
  );
}

export function PdfReaderBody(props: PdfReaderBodyProps) {
  return <PdfReaderBodyView {...usePdfReaderBodyController(props)} />;
}
