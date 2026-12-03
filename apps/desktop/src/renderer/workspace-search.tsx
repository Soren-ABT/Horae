import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  NavigationProject,
  NavigationSnapshot,
} from '../../../../packages/contracts/src/navigation.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ProjectFileQueryScope } from '../../../../packages/contracts/src/project-file-query.js';
import { SearchPalette } from './search-palette.js';
import type { SearchCommand } from './command-registry.js';
import { ArtifactDialog } from './workspace.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-library.js';
import type { KnowledgeLibraryPage } from '../../../../packages/contracts/src/knowledge-library.js';
import { sameMessageSearchSource, type MessageSearchNavigation } from './message-navigation.js';

type FileSource = {
  scope: ProjectFileQueryScope | null;
  status: 'loading' | 'ready' | 'unavailable' | 'error';
  message: string;
};
type SearchDocument = {
  identity: string;
  path: string;
  artifact: { hash: string; size: number; content: string };
  metadata: Array<{ label: string; value: string }>;
  returnFocus: HTMLElement | null;
};
const unavailable = (message: string): FileSource => ({
  scope: null,
  status: 'unavailable',
  message,
});

/** User navigation only: these lookups never consume model tools or change task grants. */
export function WorkspaceSearch({
  open,
  onClose,
  commands,
  contextKey,
  task,
  selectedTaskId,
  project,
  pendingProjectRevision,
  onNavigation,
  onConversation,
  onProject,
  onError,
  onMessageNavigation,
}: {
  open: boolean;
  onClose: () => void;
  commands: SearchCommand[];
  contextKey: string;
  task: UserTaskView | null;
  selectedTaskId: string | null;
  project: NavigationProject | null;
  pendingProjectRevision?: number;
  onNavigation: (navigation: NavigationSnapshot) => void;
  onConversation: (taskId: string, projectId: string | null) => void;
  onProject: (projectId: string) => void;
  onError: (message: string) => void;
  onMessageNavigation: (navigation: MessageSearchNavigation) => void;
}) {
  const [source, setSource] = useState<FileSource>(unavailable('当前没有可搜索的项目快照。'));
  const [retry, setRetry] = useState(0);
  const [document, setDocument] = useState<SearchDocument | null>(null);
  const [knowledgeDocument, setKnowledgeDocument] = useState<{
    source: KnowledgeLibraryPage['items'][number];
    returnFocus: HTMLElement | null;
  } | null>(null);
  const generation = useRef(0);
  const taskSnapshot = task?.projectSnapshot;
  const primary = project?.roots.find((root) => root.id === project.primaryRootId);
  const sourceKey = JSON.stringify(
    task
      ? ['task', task.view.task.id, taskSnapshot?.id, taskSnapshot?.manifestHash]
      : [
          'navigation',
          selectedTaskId,
          project?.id,
          project?.revision,
          primary?.id,
          primary?.snapshotId,
          pendingProjectRevision,
        ],
  );
  const [resolvedKey, setResolvedKey] = useState('');
  const currentContext = useRef(contextKey + sourceKey);
  currentContext.current = contextKey + sourceKey;
  useEffect(() => {
    generation.current++;
    setDocument(null);
    setKnowledgeDocument(null);
  }, [contextKey, sourceKey]);
  useLayoutEffect(() => {
    // A reopened palette starts a new user search, fencing an older activation.
    // Closing to activate a result does not invalidate that result's own request.
    if (open) generation.current++;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const settle = (value: FileSource) => {
      if (active) {
        setSource(value);
        setResolvedKey(sourceKey);
      }
    };
    if (task) {
      settle(
        taskSnapshot
          ? {
              scope: {
                kind: 'task',
                taskId: task.view.task.id,
                snapshotId: taskSnapshot.id,
                manifestHash: taskSnapshot.manifestHash,
              },
              status: 'ready',
              message: '当前任务绑定的项目快照；按文件路径搜索。',
            }
          : unavailable('当前任务没有绑定项目快照。'),
      );
    } else if (selectedTaskId) {
      settle(unavailable('当前会话尚无已确认的任务快照。'));
    } else if (!project || !primary?.snapshotId) {
      settle(unavailable('当前项目没有可搜索的主来源快照。'));
    } else if (
      pendingProjectRevision !== undefined &&
      project.revision !== pendingProjectRevision
    ) {
      settle(unavailable('原提交项目已变化；先核对首次提交，不替换它的来源。'));
    } else {
      settle({ scope: null, status: 'loading', message: '正在核对项目主来源…' });
      void window.horae
        .getProjectSnapshot({ snapshotId: primary.snapshotId, limit: 1 })
        .then((page) => {
          if (page.summary.id !== primary.snapshotId) throw new Error('项目快照身份不匹配。');
          settle({
            scope: {
              kind: 'navigation',
              projectId: project.id,
              projectRevision: project.revision,
              rootId: primary.id,
              snapshotId: page.summary.id,
              manifestHash: page.summary.manifestHash,
            },
            status: 'ready',
            message: '所选项目主来源快照；按文件路径搜索。',
          });
        })
        .catch((error: unknown) =>
          settle({
            scope: null,
            status: 'error',
            message: error instanceof Error ? error.message : '项目来源读取失败。',
          }),
        );
    }
    return () => {
      active = false;
    };
  }, [open, sourceKey, retry]);
  const effective =
    resolvedKey === sourceKey
      ? source
      : { scope: null, status: 'loading' as const, message: '正在核对项目来源…' };
  const activate = (job: (valid: () => boolean) => Promise<void>) => {
    const version = ++generation.current;
    const context = currentContext.current;
    const valid = () => version === generation.current && context === currentContext.current;
    void job(valid).catch((error: unknown) => {
      if (valid()) onError(error instanceof Error ? error.message : '无法打开搜索结果。');
    });
  };
  const openDocument = async (
    identity: string,
    path: string,
    hash: string,
    size: number,
    metadata: SearchDocument['metadata'],
    valid: () => boolean,
    returnFocus: HTMLElement | null,
  ) => {
    if (size > 256 * 1024)
      throw new Error('该原件超过 256 KiB 预览上限，请从对应资料或文件入口分段读取。');
    const artifact = await window.horae.getArtifact(hash);
    if (
      artifact.hash !== hash ||
      artifact.size !== size ||
      new TextEncoder().encode(artifact.content).byteLength !== size
    )
      throw new Error('原件身份或大小不匹配，未显示内容。');
    if (valid()) {
      setKnowledgeDocument(null);
      setDocument({ identity, path, artifact, metadata, returnFocus });
    }
  };
  return (
    <>
      <SearchPalette
        open={open}
        onClose={onClose}
        commands={commands.map((command) => ({
          ...command,
          invoke: () => {
            generation.current++;
            setDocument(null);
            setKnowledgeDocument(null);
            command.invoke();
          },
        }))}
        fileScope={effective.scope}
        fileScopeStatus={effective.status}
        fileScopeMessage={effective.message}
        messageTaskId={task?.view.task.id ?? null}
        {...(task ? { messageNextSequence: task.state.nextMessageSequence } : {})}
        onMessage={(hit) => {
          const returnFocus = document
            ? document.returnFocus
            : window.document.activeElement instanceof HTMLElement
              ? window.document.activeElement
              : null;
          activate(async (valid) => {
            const view = await window.horae.openUserMessageSearchSource({ source: hit.source });
            if (
              !sameMessageSearchSource(hit.source, view.source) ||
              view.size !== hit.size ||
              new TextEncoder().encode(view.text).byteLength !== view.size ||
              hit.matchStart < 0 ||
              hit.matchEnd <= hit.matchStart ||
              hit.matchEnd > view.text.length
            )
              throw new Error('对话原文身份或匹配位置不一致，请重新搜索。');
            const expectedHash =
              hit.source.kind === 'ROOT_GOAL' ? hit.source.contentHash : hit.source.artifactHash;
            if (view.contentHash !== expectedHash)
              throw new Error('对话原文校验不匹配，请重新搜索。');
            if (valid()) {
              setDocument(null);
              setKnowledgeDocument(null);
              onMessageNavigation({ id: crypto.randomUUID(), hit, view, returnFocus });
            }
          });
        }}
        onRetryFileScope={() => setRetry((old) => old + 1)}
        onConversation={(item) =>
          activate(async (valid) => {
            const navigation = await window.horae.listNavigation({ includeArchived: true });
            const found = navigation.conversations.find((row) => row.taskId === item.taskId);
            if (!found) throw new Error('会话已不可用，请重新搜索。');
            if (valid()) {
              onNavigation(navigation);
              onConversation(found.taskId, found.projectId);
            }
          })
        }
        onProject={(item) =>
          activate(async (valid) => {
            const navigation = await window.horae.listNavigation({ includeArchived: true });
            const found = navigation.projects.find((row) => row.id === item.id);
            if (!found || found.revision !== item.revision)
              throw new Error('项目已变化，请重新搜索。');
            if (valid()) {
              onNavigation(navigation);
              onProject(found.id);
            }
          })
        }
        onKnowledge={(item) => {
          const returnFocus = document
            ? document.returnFocus
            : window.document.activeElement instanceof HTMLElement
              ? window.document.activeElement
              : null;
          activate(async (valid) => {
            const source = await window.horae.getKnowledgeDocument({
              collectionId: item.collectionId,
              generationHash: item.generationHash,
              documentId: item.id,
              scope: { kind: 'LIBRARY' },
            });
            if (source.artifactHash !== item.artifactHash || source.size !== item.size)
              throw new Error('资料版本已变化，请重新搜索。');
            if (valid()) {
              setDocument(null);
              setKnowledgeDocument({ source: item, returnFocus });
            }
          });
        }}
        onFile={(item, scope) => {
          const returnFocus = document
            ? document.returnFocus
            : window.document.activeElement instanceof HTMLElement
              ? window.document.activeElement
              : null;
          activate(async (valid) => {
            // The actor rechecks the full source identity, including a navigation revision fence.
            await window.horae.queryProjectFileNames({ scope, query: item.path, limit: 1 });
            if (!valid()) return;
            await openDocument(
              JSON.stringify(['project', scope, item.path, item.artifactHash]),
              item.path,
              item.artifactHash,
              item.size,
              [
                { label: '来源', value: scope.kind === 'task' ? '任务绑定快照' : '项目主来源快照' },
                { label: '快照 ID', value: scope.snapshotId },
                { label: '清单 SHA-256', value: scope.manifestHash },
              ],
              valid,
              returnFocus,
            );
          });
        }}
      />
      {document && (
        <ArtifactDialog
          key={document.identity}
          artifact={document.artifact}
          path={document.path}
          title={document.path}
          metadata={document.metadata}
          returnFocus={document.returnFocus}
          onClose={() => setDocument(null)}
        />
      )}
      {knowledgeDocument && (
        <KnowledgeDocumentPreview
          document={knowledgeDocument.source}
          collection={{
            id: knowledgeDocument.source.collectionId,
            label: knowledgeDocument.source.collectionLabel,
            generationHash: knowledgeDocument.source.generationHash,
            createdAt: knowledgeDocument.source.importedAt,
          }}
          scope={{ kind: 'LIBRARY' }}
          returnFocus={knowledgeDocument.returnFocus}
          onClose={() => setKnowledgeDocument(null)}
        />
      )}
    </>
  );
}
