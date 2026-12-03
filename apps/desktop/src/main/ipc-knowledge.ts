import type { DesktopController, MainHandlers } from './ipc-types.js';
export function knowledgeHandlers(
  controller: Pick<
    DesktopController,
    | 'queryKnowledgeLibrary'
    | 'prepareRegisteredAttachments'
    | 'getAttachmentPreparation'
    | 'cancelAttachmentPreparation'
    | 'resumeAttachmentPreparation'
    | 'revokeUserAttachment'
    | 'getKnowledgePdfImport'
    | 'listKnowledgePdfImports'
    | 'cancelKnowledgePdfImport'
    | 'resumeKnowledgePdfImport'
    | 'getKnowledgeDocument'
    | 'getKnowledgeDocumentTextPage'
    | 'getKnowledgePdfPage'
    | 'getKnowledgeCollection'
    | 'listKnowledgeCollections'
    | 'bindUserKnowledge'
    | 'revokeUserKnowledge'
  >,
): MainHandlers<
  | 'queryKnowledgeLibrary'
  | 'prepareRegisteredAttachments'
  | 'getAttachmentPreparation'
  | 'cancelAttachmentPreparation'
  | 'resumeAttachmentPreparation'
  | 'revokeUserAttachment'
  | 'getKnowledgePdfImport'
  | 'listKnowledgePdfImports'
  | 'cancelKnowledgePdfImport'
  | 'resumeKnowledgePdfImport'
  | 'getKnowledgeDocument'
  | 'getKnowledgeDocumentTextPage'
  | 'getKnowledgePdfPage'
  | 'getKnowledgeCollection'
  | 'listKnowledgeCollections'
  | 'bindUserKnowledge'
  | 'revokeUserKnowledge'
> {
  return {
    queryKnowledgeLibrary: async (call) => {
      return await controller.queryKnowledgeLibrary(call.args);
    },
    prepareRegisteredAttachments: async (call) => {
      return await controller.prepareRegisteredAttachments(call.args);
    },
    getAttachmentPreparation: async (call) => {
      return await controller.getAttachmentPreparation(call.args);
    },
    cancelAttachmentPreparation: async (call) => {
      return await controller.cancelAttachmentPreparation(call.args);
    },
    resumeAttachmentPreparation: async (call) => {
      return await controller.resumeAttachmentPreparation(call.args);
    },
    revokeUserAttachment: async (call) => {
      return await controller.revokeUserAttachment(call.args);
    },
    getKnowledgePdfImport: async (call) => {
      return await controller.getKnowledgePdfImport(call.args);
    },
    listKnowledgePdfImports: async (call) => {
      return await controller.listKnowledgePdfImports(call.args);
    },
    cancelKnowledgePdfImport: async (call) => {
      return await controller.cancelKnowledgePdfImport(call.args);
    },
    resumeKnowledgePdfImport: async (call) => {
      return await controller.resumeKnowledgePdfImport(call.args);
    },
    getKnowledgeDocument: async (call) => {
      return await controller.getKnowledgeDocument(call.args);
    },
    getKnowledgeDocumentTextPage: async (call) => {
      return await controller.getKnowledgeDocumentTextPage(call.args);
    },
    getKnowledgePdfPage: async (call) => {
      return await controller.getKnowledgePdfPage(call.args);
    },
    getKnowledgeCollection: async (call) => {
      return await controller.getKnowledgeCollection(call.args);
    },
    listKnowledgeCollections: async (call) => {
      return await controller.listKnowledgeCollections(call.args);
    },
    bindUserKnowledge: async (call) => {
      return await controller.bindUserKnowledge(call.args);
    },
    revokeUserKnowledge: async (call) => {
      return await controller.revokeUserKnowledge(call.args);
    },
  };
}
