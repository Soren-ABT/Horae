import { guardChatPaste } from './composer-paste.js';
import { t } from './i18n.js';
import { WelcomeReasoning, welcomeReasoningIssue } from './welcome-reasoning.js';
import type { ModelResourceCatalog } from '../../../../packages/contracts/src/model-resources.js';
import {
  resourceReady,
  resourceModelLabel,
  type ComposerPreferencePatch,
} from './resource-composer.js';
import type { SettingsSection } from './features/settings/registry.js';
import { useRef, useState, useSyncExternalStore } from 'react';
import { chatModels } from '../../../../packages/contracts/src/chat-models.js';
import type { ConnectionSummary } from '../shared/types.js';
import type {
  NavigationProject,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import type { GoalDraft } from './draft-storage.js';
import { ChatDictationButton, ChatInput, DockPanel, WelcomeMark } from './features/chat/chat-ui.js';
import { ComposerControls, type ComposerEntry } from './features/chat/composer-controls.js';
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
import {
  attachmentActions,
  AttachmentComposer,
  type AttachmentDraftController,
} from './attachments-ui.js';
import { AttachmentDropHint, useAttachmentDrop } from './attachment-drop.js';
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
  onResourcePreferences?: (patch: ComposerPreferencePatch) => Promise<boolean> | void;
  savingModel?: boolean;
}

function WelcomeShortcuts({
  attachments,
  disabled,
  constraints,
  count,
  toggleConstraints,
}: {
  attachments: AttachmentDraftController;
  disabled: boolean;
  constraints: boolean;
  count: number;
  toggleConstraints: () => void;
}) {
  return (
    <div className="welcome-shortcuts" role="group" aria-label={t('准备任务')}>
      <button
        type="button"
        disabled={disabled || attachments.pending}
        onClick={attachments.addFiles}
      >
        <Icon name="paperclip" size={16} />
        {t('本地文件')}
      </button>
      <button
        type="button"
        disabled={disabled || attachments.pending}
        onClick={() => attachments.setPickerOpen(true)}
      >
        <Icon name="library" size={16} />
        {t('引用资料')}
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-expanded={constraints}
        onClick={toggleConstraints}
      >
        <Icon name="target" size={16} />
        {count ? t('{count} 条硬约束', { count }) : t('设置约束')}
      </button>
    </div>
  );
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
  savingModel = false,
}: ChatWelcomeProps) {
  const [constraints, setConstraints] = useState(false);
  const drop = useAttachmentDrop(attachments, pending || busy || restoringDraft);
  const openModelPools = () => openSettings('presets');
  const picker = useRef<HTMLButtonElement>(null);
  const modePicker = useRef<HTMLButtonElement>(null);
  const needsRoles = resources?.preferences.strategy === 'ULTRA';
  const canChoose = resources && chatModels(resources).length > 0;
  // At creation the task takes its own copy of the current device permission preset.
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  const reasoningIssue = welcomeReasoningIssue(
    resources,
    draft.initialReasoning,
    draft.rootGoal,
    attachments.hasItems,
  );
  const sendLabel = restoringDraft
    ? t('正在恢复草稿')
    : busy
      ? t('正在发送消息')
      : pending
        ? t('核对并重试首次发送')
        : draft.initialReasoning
          ? t('开始推理')
          : t('发送并开始');
  // The initial goal has a character limit. The separate 64 KiB budget
  // applies to follow-ups. A valid Chinese goal can exceed that byte count.
  const textTooLarge = draft.rootGoal.trim().length > 32768;
  const constraintCount = draft.hardConstraints.filter((item) => item.trim()).length;
  const constraintIssue =
    constraintCount > 32
      ? t('硬约束最多 32 条')
      : draft.hardConstraints.some((item) => item.trim().length > 8192)
        ? t('每条硬约束最多 8192 字符')
        : '';
  const modelReady = resources ? resourceReady(resources) : !!preset;
  const ready =
    pending ||
    (!busy &&
      !savingModel &&
      !reasoningIssue &&
      (!!draft.rootGoal.trim() || attachments.selections.length > 0) &&
      modelReady &&
      !textTooLarge &&
      !constraintIssue &&
      attachments.ready);
  return (
    <div className={'chat-workspace welcome-workspace' + (constraints ? ' has-dock' : '')}>
      <section className="chat-main" {...drop.handlers}>
        {drop.over && <AttachmentDropHint />}
        <div className="welcome-center">
          <WelcomeMark />
          <h1 title={project?.name}>
            {pending &&
            projectId &&
            (!project ||
              (projectRevision !== undefined && project.revision !== projectRevision)) ? (
              t('继续核对原提交的任务')
            ) : project ? (
              <>
                {t('我们应该在')}
                <span>{project.name}</span>
                {t('中做些什么？')}
              </>
            ) : (
              {
                coding: t('我们要构建什么？'),
                research: t('今天，想探索什么问题？'),
                general: t('有什么我可以帮你？'),
              }[newWorkMode(draft.mode)]
            )}
          </h1>
          {modelReady && !pending && (
            <WelcomeShortcuts
              attachments={attachments}
              disabled={busy || restoringDraft}
              constraints={constraints}
              count={constraintCount}
              toggleConstraints={() => setConstraints(!constraints)}
            />
          )}
          {!modelReady && !pending && (
            <button
              className="text-button"
              onClick={() =>
                canChoose
                  ? (needsRoles ? modePicker : picker).current?.click()
                  : openSettings('models')
              }
            >
              {needsRoles
                ? t('配置 Ultra 协作模型')
                : canChoose
                  ? t('选择聊天模型')
                  : resources?.connections.length
                    ? t('为 API 添加模型')
                    : t('接入模型 API')}{' '}
              <Icon name="arrow-right" size={15} />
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
              {project && (
                <button
                  type="button"
                  className="welcome-environment-gear has-tip"
                  aria-label={t('项目设置')}
                  onClick={() => onManageProject(project)}
                >
                  <Icon name="gear" size={17.2} />
                  <span className="composer-tip" role="tooltip" aria-hidden="true">
                    {t('项目设置')}
                  </span>
                </button>
              )}
              <span className="welcome-environment-chip">
                <Icon name="monitor" size={16} />
                {t('此计算机')}
              </span>
            </div>
            <form
              className="chat-composer"
              aria-busy={busy}
              onSubmit={(e) => {
                e.preventDefault();
                if (ready) onSend();
              }}
            >
              {resources && draft.initialReasoning && (
                <WelcomeReasoning
                  catalog={resources}
                  selection={draft.initialReasoning}
                  onChange={(initialReasoning) => onDraft({ ...draft, initialReasoning })}
                  disabled={busy || pending}
                  issue={reasoningIssue}
                  openSettings={openSettings}
                />
              )}
              <label className="sr-only" htmlFor="root-goal">
                {t('任务目标')}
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
                placeholder={
                  draft.initialReasoning
                    ? t('要单独推理的具体问题')
                    : project
                      ? t('描述你想在项目中完成的任务')
                      : t('输入任务，或拖入文件')
                }
                onKeyDown={(e) => {
                  if (shouldSubmitOnEnter(e)) {
                    e.preventDefault();
                    if (!e.repeat) e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className="composer-bottom">
                <ComposerControls
                  modelTriggerRef={picker}
                  modeTriggerRef={modePicker}
                  connections={[] as ConnectionSummary[]}
                  model={
                    pending && resources && resources.revision !== pendingResourcesRevision
                      ? t('原提交模型')
                      : resources
                        ? resourceModelLabel(resources)
                        : (preset?.primary.modelBinding.model ??
                          (pending ? t('核对原提交模型…') : t('选择模型')))
                  }
                  {...(resources
                    ? {
                        resources,
                        resourceDisabled: pending || busy || savingModel,
                        ...(onResourcePreferences ? { onResourcePreferences } : {}),
                      }
                    : {})}
                  presets={presets}
                  {...(preset ? { presetId: preset.id } : {})}
                  onSelectPreset={onPreset}
                  onConfigureModel={() => openSettings('models')}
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
                  {...(resources?.preferences.strategy === 'ULTRA'
                    ? { clusterActive: 'ULTRA' as const }
                    : preset &&
                        (preset.collaboration.kind === 'DELEGATED' ||
                          preset.collaboration.kind === 'ULTRA')
                      ? { clusterActive: preset.collaboration.kind }
                      : {})}
                  onConfigureCluster={openModelPools}
                  ultraReady={ultra}
                  additions={welcomeAdditions({
                    pending,
                    busy,
                    attachments,
                    draft,
                    onDraft,
                    project,
                    onProject,
                    onLibrary,
                    ...(resources && { resources }),
                    showConstraints: () => setConstraints(true),
                  })}
                  approvals={[
                    ...(project
                      ? [
                          {
                            label: t('项目文件'),
                            description: t('对话可直接修改选中的项目目录，并保留修改记录'),
                            icon: 'folder' as const,
                            action: onProject,
                          },
                        ]
                      : []),
                    {
                      label: t('运行设置'),
                      description: preset
                        ? t('每次推进最多 {count} 轮', { count: preset.maxSteps })
                        : pending
                          ? resources
                            ? t('正在核对原提交冻结的资源配置')
                            : t('正在核对原提交的运行预设')
                          : t('选择运行方式并配置模型'),
                      icon: 'roles',
                      action: openModelPools,
                    },
                  ]}
                />
                <ChatDictationButton inputId="root-goal" disabled={pending} />
                <button
                  type="submit"
                  className="composer-send"
                  disabled={!ready || busy}
                  aria-label={sendLabel}
                  title={sendLabel}
                >
                  {busy ? (
                    <Icon name="hourglass" running size={18} />
                  ) : (
                    <Icon name="arrow-up" size={20} />
                  )}
                </button>
              </div>
            </form>
            {!pending && constraintIssue && (
              <p className="composer-feedback" role="status">
                {constraintIssue}
                <button type="button" className="text-button" onClick={() => setConstraints(true)}>
                  {t('修改约束')}
                </button>
              </p>
            )}
            {!pending && draft.mode === 'reasoning' && (
              <p className="composer-feedback" role="status">
                {t('这份旧草稿将作为 Horae 新任务发送，原文和硬约束保留。')}
              </p>
            )}
            {(error || textTooLarge || pending) && (
              <p className="composer-feedback" role="status">
                {error ||
                  (textTooLarge
                    ? t('任务描述过长，请分段发送或添加为文件。')
                    : pending
                      ? busy
                        ? sendLabel + '…'
                        : t('尚未确认首次发送，可以重试同一条消息。')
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
                  ? t('返回草稿重新选择项目')
                  : resourceRejected
                    ? t('返回草稿重新选择模型')
                    : t('返回草稿核对附件')}
              </button>
            )}
          </div>
        </div>
      </section>
      {constraints && (
        <GoalConstraints
          {...{ draft, pending, constraintIssue, onDraft }}
          onClose={() => setConstraints(false)}
        />
      )}
    </div>
  );
}
function welcomeAdditions({
  pending,
  busy,
  attachments,
  draft,
  onDraft,
  project,
  onProject,
  onLibrary,
  resources,
  showConstraints,
}: Pick<
  ChatWelcomeProps,
  | 'pending'
  | 'busy'
  | 'attachments'
  | 'draft'
  | 'onDraft'
  | 'project'
  | 'onProject'
  | 'onLibrary'
  | 'resources'
> & { showConstraints: () => void }): ComposerEntry[] {
  const request = t('请先制定分步计划，等我确认后再执行。');
  const planned = draft.rootGoal.includes(request)
    ? draft.rootGoal
    : [draft.rootGoal, request].filter(Boolean).join('\n');
  return [
    ...(!pending ? attachmentActions(attachments) : []),
    {
      label: t('目标与硬约束'),
      description: t('随每轮重新构建的任务要求'),
      icon: 'target',
      action: showConstraints,
    },
    {
      label: t('计划'),
      description: t('在草稿中加入先制定计划的要求'),
      icon: 'plan',
      disabled: busy || pending || planned.length > 32768,
      action: () => {
        if (draft.rootGoal !== planned) onDraft({ ...draft, rootGoal: planned });
        document.getElementById('root-goal')?.focus();
      },
    },
    {
      label: t('深入推理'),
      description: t('选择独立求解或双助手讨论'),
      icon: 'reasoning',
      disabled: !resources || busy || pending,
      dividerAfter: true,
      action: () => {
        onDraft({ ...draft, initialReasoning: draft.initialReasoning ?? { kind: 'SINGLE' } });
        document.getElementById('root-goal')?.focus();
      },
    },
    ...(!pending
      ? [
          {
            label: t('项目与源文件夹'),
            description: project ? t('查看主要源与项目设置') : t('导入主要文件夹'),
            icon: 'folder' as const,
            action: onProject,
          },
        ]
      : []),
    {
      label: t('资料空间'),
      description: t('导入、检索与绑定资料'),
      icon: 'library',
      action: onLibrary,
    },
  ];
}

function GoalConstraints({
  draft,
  pending,
  constraintIssue,
  onDraft,
  onClose,
}: Pick<ChatWelcomeProps, 'draft' | 'pending' | 'onDraft'> & {
  constraintIssue: string;
  onClose: () => void;
}) {
  return (
    <DockPanel alignWithTitlebar title={t('目标与硬约束')} onClose={onClose}>
      <p className="form-note">{t('每轮执行时，Horae 都会把这些要求与任务目标一起交给模型。')}</p>
      <label>
        {t('硬约束（每行一条）')}
        <textarea
          aria-label={t('硬约束（每行一条）')}
          value={draft.hardConstraints.join('\n')}
          readOnly={pending}
          aria-invalid={!!constraintIssue}
          rows={7}
          onPaste={guardChatPaste}
          maxLength={32768}
          onChange={(e) => onDraft({ ...draft, hardConstraints: e.target.value.split('\n') })}
        />
      </label>
      <p className="form-note">
        {pending
          ? t('正在显示原提交的硬约束。核对完成前保持原提交内容。')
          : t('最多 32 条，每条最多 8192 字符。未发送的草稿不会进入模型上下文。')}
      </p>
      <label className="gm-draft">
        <input
          type="checkbox"
          checked={!!draft.pauseGlobalMemory}
          disabled={pending}
          onChange={(e) => onDraft({ ...draft, pauseGlobalMemory: e.target.checked })}
        />
        {t('本次新对话不使用全局记忆')}
      </label>
      <p className="form-note">{t('从首条消息起停用。之后可在「资料与上下文」里恢复。')}</p>
    </DockPanel>
  );
}
