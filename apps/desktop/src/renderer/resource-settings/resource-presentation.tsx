import type { IconName } from '../icons.js';
import { t } from '../i18n.js';
import type {
  ModelResourceCatalog,
  ResourceRole,
} from '../../../../../packages/contracts/src/model-resources.js';
import {
  resourceRoleIssue,
  type ResourceRoleIssue,
} from '../../../../../packages/contracts/src/resource-eligibility.js';

// Editors also open beneath the role list, sometimes outside the visible scroll area.
export function focusResourceEditor(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

export const resourceRoles: Array<{
  id: ResourceRole;
  label: string;
  icon: IconName;
}> = [
  { id: 'LARGE_EXECUTOR', label: '大模型执行者', icon: 'model' },
  { id: 'SMALL_EXECUTOR', label: '小模型执行者', icon: 'small-model' },
  { id: 'COMMANDER', label: '指挥者', icon: 'cluster' },
  { id: 'REASONING', label: '推理模型', icon: 'reasoning' },
  { id: 'CONTEXT', label: '上下文管理', icon: 'context' },
  { id: 'EMBEDDING', label: '语义检索', icon: 'semantic-search' },
  { id: 'VISION', label: '文档视觉', icon: 'document-preview' },
];

const roleDescriptions: Record<ResourceRole, string> = {
  LARGE_EXECUTOR: '可单独回答，也可执行 Ultra 分派的工作。Ultra 至少需要一个。',
  SMALL_EXECUTOR: '可单独回答，也可在 Ultra 中处理较小的工作。此项可选。',
  COMMANDER: '负责 Ultra 的分工、汇总和最终回复。',
  REASONING: '深入推理可选独立求解或双助手讨论。两位助手可以使用同一模型。',
  CONTEXT: '开启按需管理后，辅助选择和整理相关资料。',
  EMBEDDING:
    '只配聊天 API 即可在本机做全文检索。混合检索会将资料片段和查询发送到所选向量服务。聊天使用的片段仍会发给聊天模型。',
  VISION: '读取文档中的图片、表格和公式。需要支持图片输入。',
};
export const roleDescription = (role: ResourceRole) => t(roleDescriptions[role]);

const issueMessages: Record<ResourceRoleIssue, string> = {
  MODEL_REMOVED: '模型已移除',
  MODEL_DISABLED: '模型已停用',
  API_REMOVED: '连接已移除',
  API_DISABLED: '连接已停用',
  CREDENTIAL_MISSING: '缺少可用密钥',
  EMBEDDING_PROVIDER_UNSUPPORTED: '需要 OpenAI 兼容的向量接口',
  VISION_PROVIDER_UNSUPPORTED: '此连接不支持图片输入',
  STRUCTURED_TEXT_REQUIRED: '需要支持文本回复',
  EMBEDDING_CAPABILITY_REQUIRED: '请选择支持 Embeddings 的模型',
  VISION_CAPABILITY_REQUIRED: '请在模型参数中确认支持图片输入',
};
export const roleIssueLabel = (issue: ResourceRoleIssue) => t(issueMessages[issue]);

export function eligibleMembers(catalog: ModelResourceCatalog, role: ResourceRole) {
  const pool = catalog.pools.find((item) => item.role === role);
  if (!pool?.enabled) return [];
  return pool.members.flatMap((member) => {
    const model = catalog.models.find((item) => item.id === member.modelEntryId);
    const api = model && catalog.connections.find((item) => item.id === model.apiConnectionId);
    return model && !resourceRoleIssue(role, model, api) ? [model] : [];
  });
}

export const apiDefaults = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  google: 'https://generativelanguage.googleapis.com',
};

export function resourceError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/REVISION|VERSION_CONFLICT|CONFIG_CHANGED/.test(message))
    return t('配置已更新，请重新打开后保存。');
  if (/IN_USE|REFERENCED/.test(message)) return t('此项仍被使用，请先移除相关引用。');
  if (/POOL_MEMBER_UNAVAILABLE/.test(message))
    return t('此模型无法用于该角色，请检查连接和模型能力。');
  if (/CREDENTIAL|API_KEY/.test(message)) return t('请填写该服务的 API Key。');
  if (/API_IDENTITY_CHANGE|ACCOUNT_IDENTITY_CHANGE/.test(message))
    return t('请新建接入以更换地址或账户。');
  return t('操作未完成，配置已保留，请重试。');
}
