import { useEffect, useState } from 'react';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { Mode } from '../../../shared/types.js';
import type { AttachmentDraftController } from '../../attachments-ui.js';
import { t } from '../../i18n.js';
import type { ComposerEntry } from './composer-controls.js';
import {
  findReferences,
  referenceDirectory,
  type ReferenceMatch,
  type ReferenceRule,
} from './composer-reference.js';

type Result =
  | { source: 'library'; query: string; page: KnowledgeLibraryPage }
  | { source: 'instructions'; rules: ReferenceRule[] }
  | { source: 'error'; directory: ReferenceMatch['source']; query: string };

export type EditorOption = ComposerEntry & { badge?: string };
type Ports = {
  match: ReferenceMatch | null;
  mode: Mode;
  attachments: Pick<
    AttachmentDraftController,
    'entries' | 'pending' | 'addRegistered' | 'setPickerOpen'
  >;
  maxLength: number;
  insert: (text: string) => void;
  showRules: () => void;
  openSettings: () => void;
};
type ActivePorts = Ports & { match: ReferenceMatch };

function useDirectory(match: ReferenceMatch | null) {
  const [result, setResult] = useState<Result | null>(null);
  const source = match?.source;
  const query = match?.source === 'library' ? match.query : '';
  useEffect(() => {
    setResult(null);
    if (!source) return;
    let active = true;
    const timer = setTimeout(
      async () => {
        try {
          if (source === 'instructions') {
            const settings = await window.horae.agentMd({ action: 'get' });
            if (active) setResult({ source, rules: referenceDirectory(settings) });
          } else {
            const page = await window.horae.queryKnowledgeLibrary({ query, limit: 8 });
            if (active) setResult({ source, query, page });
          }
        } catch {
          if (active) setResult({ source: 'error', directory: source, query });
        }
      },
      source === 'library' && query ? 120 : 0,
    );
    return () => {
      clearTimeout(timer);
      active = false;
    };
  }, [source, query]);
  if (!result) return null;
  if (result.source === 'error')
    return source === result.directory && query === result.query ? result : null;
  if (result.source !== source || (result.source === 'library' && result.query !== query))
    return null;
  return result;
}

function libraryOptions(page: KnowledgeLibraryPage | null, ports: ActivePorts): EditorOption[] {
  const { attachments, insert, match } = ports;
  const added = new Set(
    attachments.entries.flatMap(({ documents }) =>
      (documents ?? []).map((item) =>
        JSON.stringify([item.collectionId, item.generationHash, item.documentId]),
      ),
    ),
  );
  const actions = (page?.items ?? []).map((doc): EditorOption => {
    const key = JSON.stringify([doc.collectionId, doc.generationHash, doc.id]);
    const duplicate = added.has(key);
    return {
      command: key,
      badge: duplicate ? t('已添加') : t('附加'),
      label: doc.path.split('/').at(-1) || doc.path,
      description: doc.collectionLabel + ' · ' + doc.path,
      icon: 'paperclip',
      disabled: attachments.pending || duplicate,
      action: () => {
        if (
          attachments.addRegistered([
            {
              documentId: doc.id,
              collectionId: doc.collectionId,
              generationHash: doc.generationHash,
            },
          ])
        )
          insert(match.draft);
      },
    };
  });
  if (!match.query)
    actions.push({
      command: 'instructions',
      badge: '@#',
      label: t('引用 Agent 指令'),
      description: t('选择按需回读的章节'),
      icon: 'book-open',
      action: ports.showRules,
      disabled: match.draft.length + 2 > ports.maxLength,
    });
  if (!match.query || page?.nextCursor || !page)
    actions.push({
      command: 'browse',
      badge: t('多选'),
      label: t('从资料空间选择'),
      description: t('按名称和来源搜索'),
      icon: 'library',
      disabled: attachments.pending,
      action: () => {
        if (page) insert(match.draft);
        attachments.setPickerOpen(true);
      },
    });
  return actions;
}

function instructionOptions(rules: ReferenceRule[], ports: ActivePorts): EditorOption[] {
  const { draft, query } = ports.match;
  const matches = findReferences(rules, query, ports.mode);
  const actions = matches.slice(0, 24).map((rule): EditorOption => {
    const token = '@agentmd(' + rule.origin + '#' + rule.id + ')';
    const tooLong = draft.length + token.length > ports.maxLength;
    const added = draft.includes(token);
    const label = rule.origin === 'personal' ? t('个人指令') : t('默认指令');
    return {
      label: rule.title || rule.id,
      command: token,
      icon: 'book-open',
      description: token + (rule.scoped ? ' · ' + t('仍需符合章节条件') : ''),
      badge: added ? t('已添加') : tooLong ? t('超出长度') : label,
      disabled: added || tooLong,
      action: () => ports.insert(draft + token),
    };
  });
  if (!query)
    actions.push({
      label: t('管理 Agent 指令'),
      command: 'settings',
      icon: 'gear',
      badge: t('设置'),
      description: t('编辑默认指令或个人指令'),
      action: () => {
        ports.insert(draft);
        ports.openSettings();
      },
    });
  return actions;
}

export function referenceOptions(result: Result | null, ports: ActivePorts): EditorOption[] {
  const rows =
    result?.source === 'library'
      ? libraryOptions(result.page, ports)
      : result?.source === 'instructions'
        ? instructionOptions(result.rules, ports)
        : [];
  if (rows.length) return rows;
  const label = !result
    ? t('正在读取…')
    : result.source === 'error'
      ? t('无法读取引用目录')
      : ports.match.source === 'library'
        ? t('未找到匹配的资料')
        : t('未找到匹配的指令章节');
  const actions: EditorOption[] = [
    {
      label,
      icon: 'search',
      description: t('按 Esc 保留原文'),
      command: 'notice',
      badge: 'Esc',
      disabled: true,
      action: () => {},
    },
  ];
  if (result?.source === 'error') {
    if (ports.match.source === 'library') actions.push(...libraryOptions(null, ports));
    else
      actions.push({
        label: t('管理 Agent 指令'),
        command: 'settings',
        icon: 'gear',
        badge: t('设置'),
        description: t('编辑默认指令或个人指令'),
        action: ports.openSettings,
      });
  }
  return actions;
}

export function useReferenceOptions(ports: Ports): EditorOption[] {
  const result = useDirectory(ports.match);
  return ports.match ? referenceOptions(result, { ...ports, match: ports.match }) : [];
}
