import { type KnowledgePdfPage } from '../../../../../../packages/contracts/src/pdf-api.js';

export const pdfPageStatusLabel: Record<KnowledgePdfPage['extractionStatus'], string> = {
  EXTRACTED: '已提取文本',
  NO_TEXT: '未提取到文本',
  FAILED: '文本提取失败',
  NOT_ATTEMPTED: '尚未尝试提取',
  LIMIT_EXCEEDED: '文本提取超出限额',
};
