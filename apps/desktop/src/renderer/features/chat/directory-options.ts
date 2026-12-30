import { useEffect, useState } from 'react';
import { t } from '../../i18n.js';
import { useIntegrationPreview, type IntegrationIntent } from '../../integration-preview.js';
import type { EditorOption } from './reference-options.js';
import type { DirectoryMatch } from './composer-command.js';

export type DirectoryTaskRef = { id: string; authorizationVersion: number };
type Directory = {
  filter: (query: string, open: (intent: IntegrationIntent) => void) => EditorOption[];
};
type Loaded = { key: string; data: Directory | null };

async function readDirectory(
  source: DirectoryMatch['source'],
  taskId: string | null,
  authorization: number | null,
): Promise<Directory> {
  if (source === 'skills') {
    const { readSkillDirectory } = await import('./skill-directory.js');
    return readSkillDirectory(taskId, authorization);
  }
  if (!taskId) return { filter: () => [] };
  const { readGrantDirectory } = await import('./grant-directory.js');
  return readGrantDirectory(taskId);
}

function notice(label: string): EditorOption {
  return {
    label,
    command: 'notice',
    description: t('按 Esc 保留原文'),
    disabled: true,
    icon: 'search',
    badge: 'Esc',
    action: () => {},
  };
}

/** Read once per explicit menu session. The filter and keyboard navigation are local. */
export function useDirectoryOptions(
  match: DirectoryMatch | null,
  task: DirectoryTaskRef | undefined,
  openSettings: (source: DirectoryMatch['source']) => void,
): EditorOption[] {
  const preview = useIntegrationPreview();
  const [result, setResult] = useState<Loaded | null>(null);
  const taskId = task?.id ?? null;
  const authorization = task?.authorizationVersion ?? null;
  const source = match?.source;
  const key = source ? JSON.stringify([source, taskId, authorization]) : null;
  useEffect(() => {
    if (!key || !source) {
      setResult(null);
      return;
    }
    let current = true;
    const request = setTimeout(() => {
      void readDirectory(source, taskId, authorization)
        .then((data) => {
          if (current) setResult({ key, data });
        })
        .catch(() => {
          if (current) setResult({ key, data: null });
        });
    }, 0);
    return () => {
      current = false;
      clearTimeout(request);
    };
  }, [key, source, taskId, authorization]);
  if (!match || !source) return [];
  const skills = source === 'skills';
  if (!result || key !== result.key)
    return [notice(skills ? t('正在读取技能目录…') : t('正在读取…'))];
  const open: EditorOption = {
    command: 'all-' + source,
    label: skills ? t('查看全部技能') : t('查看全部服务'),
    description: skills ? t('先预览来源、版本和作用范围') : t('查看工具与对话授权'),
    icon: 'gear',
    badge: t('设置'),
    action: () => openSettings(source),
  };
  if (!result.data || !preview)
    return [notice(skills ? t('无法读取技能目录') : t('无法读取本对话授权')), open];
  const { query } = match;
  const rows = result.data.filter(query, preview.open);
  if (!rows.length) {
    const empty = skills
      ? !query && !task
        ? t('还没有个人技能')
        : t('没有匹配的技能。')
      : !task
        ? t('对话开始后可查看专属授权')
        : query
          ? t('没有匹配的工具')
          : t('尚未给本对话授权工具');
    rows.push(notice(empty));
  }
  return [...rows, open];
}
