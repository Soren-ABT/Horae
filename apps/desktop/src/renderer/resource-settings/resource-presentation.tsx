import type { ResourceRole } from '../../../../../packages/contracts/src/model-resources.js';

export const resourceRoles: Array<{
  id: ResourceRole;
  label: string;
  icon: 'compose' | 'activity' | 'cluster' | 'reasoning' | 'panel';
}> = [
  { id: 'LARGE_EXECUTOR', label: '大模型执行者', icon: 'compose' },
  { id: 'SMALL_EXECUTOR', label: '小模型执行者', icon: 'activity' },
  { id: 'COMMANDER', label: '指挥者', icon: 'cluster' },
  { id: 'REASONING', label: '推理模型', icon: 'reasoning' },
  { id: 'CONTEXT', label: '上下文管理', icon: 'panel' },
  { id: 'EMBEDDING', label: '语义检索', icon: 'panel' },
  { id: 'VISION', label: '文档视觉', icon: 'panel' },
];

export const apiDefaults = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  google: 'https://generativelanguage.googleapis.com',
};

export function resourceError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/REVISION|VERSION_CONFLICT|CONFIG_CHANGED/.test(message))
    return '配置已更新，请重新打开后保存。';
  if (/IN_USE|REFERENCED/.test(message)) return '此项仍被使用，请先移除相关引用。';
  if (/CREDENTIAL|API_KEY/.test(message)) return '请填写该服务的 API Key。';
  if (/API_IDENTITY_CHANGE|ACCOUNT_IDENTITY_CHANGE/.test(message))
    return '请新建接入以更换地址或账户。';
  return '操作未完成，配置已保留，请重试。';
}
