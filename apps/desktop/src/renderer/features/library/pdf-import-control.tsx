import {
  usePdfImportControlController,
  type PdfImportControlProps,
} from './pdf-import-control-controller.js';
import { PdfImportControlView } from './pdf-import-control-view.js';

/** Import acknowledgement is durable; leaving this view never cancels the backend job. */
export function PdfImportControl(props: PdfImportControlProps) {
  return <PdfImportControlView {...usePdfImportControlController(props)} />;
}
