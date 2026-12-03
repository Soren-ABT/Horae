import { Engine } from '../engine.js';

export interface DocumentsRequestsPorts {
  engine: Pick<
    Engine,
    | 'knowledgeDocument'
    | 'pdfImportGet'
    | 'pdfImportList'
    | 'pdfImportInspect'
    | 'knowledgeDocumentTextPage'
    | 'knowledgePdfPageDescriptor'
  >;
}

export const DocumentsRequests = {
  'control.knowledgeDocument': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.knowledgeDocument(payload),
  'control.pdfImportGet': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.pdfImportGet(payload),
  'control.pdfImportList': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.pdfImportList(payload),
  'control.pdfImportInspect': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.pdfImportInspect(payload),
  'control.knowledgeDocumentTextPage': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.knowledgeDocumentTextPage(payload),
  'control.knowledgePdfPageDescriptor': async (ports: DocumentsRequestsPorts, payload?: unknown) =>
    ports.engine.knowledgePdfPageDescriptor(payload),
};
