import {
  GetKnowledgePdfImportInputSchema,
  type KnowledgePdfImport,
} from '../../../../../../packages/contracts/src/pdf-api.js';

export const importRequestKey = 'horae.pdf-import-request.v1';
export function pendingImportId(): string | null {
  try {
    const raw = localStorage.getItem(importRequestKey);
    if (!raw) return null;
    return GetKnowledgePdfImportInputSchema.parse(JSON.parse(raw)).requestId;
  } catch {
    return null;
  }
}
export const finishedImport = (job: KnowledgePdfImport) =>
  ['READY', 'FAILED', 'CANCELLED'].includes(job.state);
export const importStateLabel: Record<KnowledgePdfImport['state'], string> = {
  CAPTURING: '正在保存原件',
  CAPTURED: '原件已保存',
  PARSING: '正在提取文本',
  CANCELLING: '正在确认解析器退出',
  RECOVERY_REQUIRED: '需要显式恢复',
  READY: '导入完成',
  FAILED: '导入失败',
  CANCELLED: '已取消',
};
