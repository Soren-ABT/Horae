import type {
  ModelResourceCatalog,
  ResourcePreferences,
} from '../../../../packages/contracts/src/model-resources.js';
import { resourceReady, resourceModelLabel } from './resource-composer.js';
import type { SettingsSection } from './features/settings/registry.js';
import { useState, useSyncExternalStore } from 'react';
import type { ConnectionSummary } from '../shared/types.js';
import type {
  NavigationProject,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import type { GoalDraft } from './draft-storage.js';
import { ChatInput, DockPanel, WelcomeMark } from './features/chat/chat-ui.js';
import { ComposerControls } from './features/chat/composer-controls.js';
import { Icon } from './icons.js';
import { newWorkMode } from './presentation.js';
import { shouldSubmitOnEnter } from './features/settings/preferences.js';
import {
  getPreferences,
  setPreferences,
  subscribePreferences,
} from './features/settings/preferences.js';
import type { SelectablePermissionPreset } from '../../../../packages/contracts/src/sandbox.js';
import { ProjectPicker } from './project-picker.js';
import { AttachmentComposer, type AttachmentDraftController } from './attachments-ui.js';
import type { AttachmentSelection } from '../../../../packages/contracts/src/attachments.js';

interface ChatWelcomeProps {
  attachments: AttachmentDraftController;
  frozenAttachments?: AttachmentSelection[] | undefined;
  draft: GoalDraft;
  onDraft: (draft: GoalDraft) => void;
  project: NavigationProject | null;
  projects: NavigationProject[];
  projectId: string | null;
  projectRevision?: number;
  onSelectProject: (id: string | null) => void;
  onCreateProject: () => void;
  onManageProject: (project: NavigationProject) => void;
  presets: RunPresetVersion[];
  preset: RunPresetVersion | null;
  onPreset: (preset: RunPresetVersion) => void;
  onSend: () => void;
  openSettings: (section: SettingsSection) => void;
  onProject: () => void;
  onLibrary: () => void;
  busy: boolean;
  restoringDraft?: boolean;
  pendingResourcesRevision?: number | undefined;
  error: string;
  ultra: boolean;
  pending: boolean;
  projectRejected: boolean;
  attachmentRejected?: boolean;
  resourceRejected?: boolean;
  onReturnToDraft: () => void;
  resources?: ModelResourceCatalog | null;
  onResourcePreferences?: (patch: Partial<Omit<ResourcePreferences, 'revision'>>) => void;
}

export function ChatWelcome({
  attachments,
  frozenAttachments,
  draft,
  onDraft,
  project,
  projects,
  projectId,
  projectRevision,
  onSelectProject,
  onCreateProject,
  onManageProject,
  presets,
  preset,
  onPreset,
  onSend,
  openSettings,
  onProject,
  onLibrary,
  busy,
  restoringDraft = false,
  pendingResourcesRevision,
  error,
  ultra,
  pending,
  projectRejected,
  attachmentRejected = false,
  resourceRejected = false,
  onReturnToDraft,
  resources,
  onResourcePreferences,
}: ChatWelcomeProps) {
  const [constraints, setConstraints] = useState(false);
  const [micHint, setMicHint] = useState(false);
  const openModelPools = () => openSettings('presets');
  /*
   * Before a task exists there is no frozen preset yet, so the menu edits the
   * device default that seeds the next task. `applyDefaultPermission` applies it
   * right after creation; the task then keeps its own copy.
   */
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  const sendLabel = restoringDraft
    ? '正在恢复草稿'
    : busy
      ? '正在发送消息'
      : pending
        ? '核对并重试首次发送'
        : '发送并开始';
  const textTooLarge = new TextEncoder().encode(draft.rootGoal.trim()).byteLength > 65536;
  const constraintsValid =
    draft.hardConstraints.filter((item) => item.trim()).length <= 32 &&
    draft.hardConstraints.every((item) => item.trim().length <= 8192);
  const ready =
    pending ||
    (!busy &&
      !!draft.rootGoal.trim() &&
      (resources ? resourceReady(resources) : !!preset) &&
      !textTooLarge &&
      constraintsValid &&
      attachments.ready);
  return (
    <div className={'chat-workspace welcome-workspace' + (constraints ? ' has-dock' : '')}>
      <section className="chat-main">
        <div className="welcome-center">
          <WelcomeMark />
          <h1>
            {pending &&
            projectId &&
            (!project ||
              (projectRevision !== undefined && project.revision !== projectRevision)) ? (
              '继续核对原提交的任务'
            ) : project ? (
              <>
                我们应该在<span>{project.name}</span>中做些什么？
              </>
            ) : (
              {
                coding: '我们要构建什么？',
                research: '今天，想探索什么问题？',
                general: '有什么我可以帮你？',
              }[newWorkMode(draft.mode)]
            )}
          </h1>
          {!(resources ? resourceReady(resources) : preset) && !pending && (
            <button className="text-button" onClick={openModelPools}>
              先配置模型角色池 <span>↗</span>
            </button>
          )}
        </div>
        <div className="chat-composer-dock">
          <div className="chat-composer-width">
            <div className="welcome-environment project-environment">
              <ProjectPicker
                projects={projects}
                selectedId={projectId}
                {...(projectRevision !== undefined ? { pendingRevision: projectRevision } : {})}
                pending={pending}
                busy={busy}
                onSelect={onSelectProject}
                onCreate={onCreateProject}
                onManage={onManageProject}
              />
              <span className="welcome-environment-chip has-tip">
                <Icon name="monitor" size={17.5} />
                此计算机
                <span className="composer-tip" role="tooltip" aria-hidden="true">
                  此计算机
                </span>
              </span>
              {project && (
                <button
                  type="button"
                  className="welcome-environment-gear has-tip"
                  aria-label="项目设置"
                  onClick={() => onManageProject(project)}
                >
                  <Icon name="gear" size={17.2} />
                  <span className="composer-tip" role="tooltip" aria-hidden="true">
                    项目设置
                  </span>
                </button>
              )}
            </div>
            <form
              className="chat-composer"
              aria-busy={busy}
              onSubmit={(e) => {
                e.preventDefault();
                if (ready) onSend();
              }}
            >
              <label className="sr-only" htmlFor="root-goal">
                任务目标
              </label>
              <AttachmentComposer
                controller={attachments}
                disabled={pending}
                {...(frozenAttachments ? { frozen: frozenAttachments } : {})}
              />
              <ChatInput
                id="root-goal"
                value={draft.rootGoal}
                readOnly={pending}
                maxLength={32768}
                onChange={(e) => onDraft({ ...draft, rootGoal: e.target.value })}
                placeholder="随心输入"
                onKeyDown={(e) => {
                  if (shouldSubmitOnEnter(e)) {
                    e.preventDefault();
                    if (!e.repeat) e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className="composer-bottom">
                <ComposerControls
                  connections={[] as ConnectionSummary[]}
                  model={
                    pending && resources && resources.revision !== pendingResourcesRevision
                      ? '原提交模型'
                      : resources
                        ? resourceModelLabel(resources)
                        : (preset?.primary.modelBinding.model ??
                          (pending ? '核对原提交模型…' : '选择模型'))
                  }
                  {...(resources
                    ? {
                        resources,
                        resourceDisabled: pending || busy,
                        ...(onResourcePreferences ? { onResourcePreferences } : {}),
                      }
                    : {})}
                  presets={presets}
                  {...(preset ? { presetId: preset.id } : {})}
                  onSelectPreset={onPreset}
                  onConfigureModel={openModelPools}
                  openSettings={openSettings}
                  {...(resources
                    ? { approvalMode: resources.preferences.approvalMode }
                    : preset
                      ? { approvalMode: preset.approvalMode }
                      : {})}
                  permissionPreset={preferences.defaultPermissionPreset}
                  permissionEnforcement="partial"
                  onPermissionPreset={(next: SelectablePermissionPreset) =>
                    setPreferences({ defaultPermissionPreset: next })
                  }
                  collaborationActive={
                    resources?.preferences.extraReview ?? preset?.collaboration.kind === 'PAIRED'
                  }
                  {...(resources?.preferences.strategy === 'ULTRA'
                    ? { clusterActive: 'ULTRA' as const }
                    : preset &&
                        (preset.collaboration.kind === 'DELEGATED' ||
                          preset.collaboration.kind === 'ULTRA')
                      ? { clusterActive: preset.collaboration.kind }
                      : {})}
                  onConfigureCollaboration={openModelPools}
                  onConfigureCluster={openModelPools}
                  ultraReady={ultra}
                  additions={[
                    ...(!pending
                      ? [
                          {
                            label: '添加文件',
                            description: 'PDF、UTF-8 文本、代码和数据',
                            icon: 'paperclip' as const,
                            action: attachments.addFiles,
                          },
                          {
                            label: '从资料空间选择',
                            description: '仅附加所选文档',
                            icon: 'folder' as const,
                            action: () => attachments.setPickerOpen(true),
                          },
                        ]
                      : []),
                    ...(!pending
                      ? [
                          {
                            label: '项目与源文件夹',
                            description: project ? '查看主要源与项目设置' : '导入主要文件夹',
                            icon: 'folder' as const,
                            action: onProject,
                          },
                        ]
                      : []),
                    {
                      label: '资料空间',
                      description: '导入、检索与绑定资料',
                      icon: 'paperclip',
                      action: onLibrary,
                    },
                    {
                      label: '目标与硬约束',
                      description: '随每轮重新构建的任务要求',
                      icon: 'compose',
                      action: () => setConstraints(true),
                    },
                  ]}
                  approvals={[
                    {
                      label:
                        pending && !preset
                          ? '核对原提交权限'
                          : (resources?.preferences.workspaceEdits ??
                              preset?.permissions.workspaceEdits)
                            ? '工作副本编辑已允许'
                            : '项目只读',
                      description:
                        pending && !preset
                          ? resources
                            ? '正在核对原提交冻结的资源与权限'
                            : '原提交的运行预设读取后显示权限范围'
                          : (resources?.preferences.workspaceEdits ??
                              preset?.permissions.workspaceEdits)
                            ? '首发将直接在项目目录中修改，并保留可审查版本'
                            : resources
                              ? '新增修改权限需在角色池运行设置中明确确认'
                              : '新增修改权限需在预设中明确确认',
                      icon: 'shield',
                      action: openModelPools,
                    },
                    {
                      label: '运行设置',
                      description: preset
                        ? `每次推进最多 ${preset.maxSteps} 轮`
                        : pending
                          ? resources
                            ? '正在核对原提交冻结的资源配置'
                            : '正在核对原提交的运行预设'
                          : '选择运行方式并配置模型',
                      icon: 'compose',
                      action: openModelPools,
                    },
                  ]}
                />
                <button
                  type="button"
                  className="composer-mic has-tip"
                  aria-label="语音输入"
                  onClick={() => {
                    document.getElementById('root-goal')?.focus();
                    setMicHint(true);
                  }}
                >
                  <Icon name="mic" size={18} />
                  <span className="composer-tip" role="tooltip" aria-hidden="true">
                    语音输入
                  </span>
                </button>
                <button
                  type="submit"
                  className="composer-send"
                  disabled={!ready || busy}
                  aria-label={sendLabel}
                  title={sendLabel}
                >
                  {busy ? <Icon name="clock" size={18} /> : <Icon name="arrow-up" size={20} />}
                </button>
              </div>
            </form>
            {micHint && (
              <p className="composer-feedback" role="status">
                按 Win+H 使用系统听写，转写结果会进入输入框。
              </p>
            )}
            {!pending && draft.mode === 'reasoning' && (
              <p className="composer-feedback" role="status">
                这份旧草稿将作为 Horae 新任务发送，原文和硬约束保留。
              </p>
            )}
            {(error || textTooLarge || pending) && (
              <p className="composer-feedback" role="status">
                {error ||
                  (textTooLarge
                    ? '消息超过 64 KiB，请缩短后发送。'
                    : pending
                      ? busy
                        ? sendLabel + '…'
                        : '尚未确认首次发送，可以重试同一条消息。'
                      : '')}
              </p>
            )}
            {pending && (projectRejected || attachmentRejected || resourceRejected) && (
              <button
                type="button"
                className="text-button first-send-recovery"
                disabled={busy}
                onClick={onReturnToDraft}
              >
                {projectRejected
                  ? '返回草稿重新选择项目'
                  : resourceRejected
                    ? '返回草稿重新选择模型'
                    : '返回草稿核对附件'}
              </button>
            )}
          </div>
        </div>
      </section>
      {constraints && (
        <DockPanel alignWithTitlebar title="目标与硬约束" onClose={() => setConstraints(false)}>
          <p className="form-note">这些要求保存在任务契约中，每轮从外部权威状态重新构建。</p>
          <label>
            硬约束（每行一条）
            <textarea
              aria-label="硬约束（每行一条）"
              value={draft.hardConstraints.join('\n')}
              readOnly={pending}
              rows={7}
              maxLength={32768}
              onChange={(e) => onDraft({ ...draft, hardConstraints: e.target.value.split('\n') })}
            />
          </label>
          <p className="form-note">
            {pending
              ? '正在显示原提交的硬约束。核对完成前保持原提交内容。'
              : '最多 32 条，每条最多 8192 字符。未发送的草稿不会进入模型上下文。'}
          </p>
        </DockPanel>
      )}
    </div>
  );
}
