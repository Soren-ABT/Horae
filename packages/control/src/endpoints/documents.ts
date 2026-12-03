import { KernelClient } from '../../../kernel/src/index.js';
import { PdfCoordinator } from '../pdf-coordinator.js';
import {
  GetKnowledgeDocumentInputSchema,
  GetKnowledgeDocumentTextPageInputSchema,
  GetKnowledgePdfPageInputSchema,
  GetKnowledgePdfImportInputSchema,
  ListKnowledgePdfImportsInputSchema,
  ControlKnowledgePdfImportInputSchema,
} from '../../../contracts/src/pdf-api.js';
import type { Identity } from '../endpoint-types.js';
export interface DocumentsPorts {
  pdfCoordinator: PdfCoordinator;
  client: Pick<KernelClient, 'request'>;
}
async function handleImportKnowledgePdfs(
  ports: DocumentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.pdfCoordinator.begin(raw, identity!);
}
async function handleGetKnowledgePdfImport(ports: DocumentsPorts, raw: unknown): Promise<unknown> {
  return ports.pdfCoordinator.get(GetKnowledgePdfImportInputSchema.parse(raw));
}
async function handleListKnowledgePdfImports(
  ports: DocumentsPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.pdfCoordinator.list(ListKnowledgePdfImportsInputSchema.parse(raw));
}
async function handleCancelKnowledgePdfImport(
  ports: DocumentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.pdfCoordinator.cancel(ControlKnowledgePdfImportInputSchema.parse(raw), identity!);
}
async function handleResumeKnowledgePdfImport(
  ports: DocumentsPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  return ports.pdfCoordinator.resume(ControlKnowledgePdfImportInputSchema.parse(raw), identity!);
}
async function handleGetKnowledgeDocument(ports: DocumentsPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.knowledgeDocument',
    GetKnowledgeDocumentInputSchema.parse(raw),
  );
}
async function handleGetKnowledgeDocumentTextPage(
  ports: DocumentsPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.client.request(
    'control.knowledgeDocumentTextPage',
    GetKnowledgeDocumentTextPageInputSchema.parse(raw),
  );
}
async function handleGetKnowledgePdfPage(ports: DocumentsPorts, raw: unknown): Promise<unknown> {
  return ports.pdfCoordinator.pdfPage(GetKnowledgePdfPageInputSchema.parse(raw));
}
export const DocumentsEndpoints = {
  'desktop.importKnowledgePdfs': handleImportKnowledgePdfs,
  'desktop.getKnowledgePdfImport': handleGetKnowledgePdfImport,
  'desktop.listKnowledgePdfImports': handleListKnowledgePdfImports,
  'desktop.cancelKnowledgePdfImport': handleCancelKnowledgePdfImport,
  'desktop.resumeKnowledgePdfImport': handleResumeKnowledgePdfImport,
  'desktop.getKnowledgeDocument': handleGetKnowledgeDocument,
  'desktop.getKnowledgeDocumentTextPage': handleGetKnowledgeDocumentTextPage,
  'desktop.getKnowledgePdfPage': handleGetKnowledgePdfPage,
};
