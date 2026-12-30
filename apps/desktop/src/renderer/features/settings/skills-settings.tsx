import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { SkillCatalogQuery } from '../../../../../../packages/contracts/src/desktop-skills.js';
import { ProjectPathSchema } from '../../../../../../packages/contracts/src/project.js';
import type { SkillCard } from '../../../../../../packages/contracts/src/skills.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { DesktopSnapshot } from '../../../shared/types.js';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { Button } from '../../design/primitives.js';
import { SettingsPage, Segmented } from '../../ui/index.js';
import { globalSkillsOnly, skillChange } from './skills-catalog.js';
import { selectionState, skillTitle } from '../../integrations/skills-catalog.js';
import { useSkillCatalog } from './skills-controller.js';
import { SkillDialog, type SkillDetail } from './skills-detail.js';
import { SkillsList } from './skills-list.js';
import { resolveSkillPreview } from './skills-preview.js';
import type { SkillPreviewIntent } from '../../integrations/skills-preview.js';
import { navigateIntegrationResults } from './integration-search.js';
import './skills-settings.css';

function ProjectScope({
  path,
  apply,
}: {
  path: string | null;
  apply: (path: string | null) => void;
}) {
  const [draft, setDraft] = useState(path ?? '');
  const value = draft.trim().replaceAll('\\', '/').replace(/\/$/u, '') || null;
  const invalid = !!draft.trim() && (!value || !ProjectPathSchema.safeParse(value).success);
  return (
    <details className="skills-scope">
      <summary>
        <Icon name="chevron" size={15} />
        {t('按项目路径查看')}
        {path && <code dir="auto">{path}</code>}
      </summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!invalid && value !== path) apply(value);
        }}
      >
        <label>
          {t('相对项目路径')}
          <input
            aria-invalid={invalid}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            placeholder="src/components"
            spellCheck={false}
            autoComplete="off"
            maxLength={1024}
          />
        </label>
        <Button type="submit" disabled={invalid || value === path}>
          {t('查看目录')}
        </Button>
        {path && (
          <Button
            variant="ghost"
            onClick={() => {
              setDraft('');
              apply(null);
            }}
          >
            {t('清除路径')}
          </Button>
        )}
      </form>
      {invalid && <p role="alert">{t('请输入项目内的相对路径，例如 src/components。')}</p>}
    </details>
  );
}

function ChatSelection({
  title,
  globalOnly,
  state,
  active,
  closed,
  inspect,
  disable,
}: {
  title: string;
  globalOnly: boolean;
  state: ReturnType<typeof selectionState>;
  active: SkillCard | null;
  closed: boolean;
  inspect: () => void;
  disable: () => void;
}) {
  const activity = {
    automatic: t('未手动选择。编程和研究模式可按问题自动匹配内置技能。'),
    disabled: t('已停用，重新选择后恢复。'),
    changed: t('已选技能的来源或权限发生变化，请重新核对。'),
    outside: t('已选技能不在当前路径的目录中。'),
    selected: '',
  }[state];
  return (
    <div className="skills-current">
      <div className="skill-copy">
        {globalOnly && <span>{t('当前对话未关联可读项目，仅显示全局技能。')}</span>}
        <strong dir="auto">{title}</strong>
        {active && (
          <button className="skill-pin" onClick={inspect}>
            {t('已选技能 · {name}', { name: skillTitle(active) })}
          </button>
        )}
        {closed ? (
          <span>{t('对话已结束，技能仅供查看。')}</span>
        ) : (
          activity && <span>{activity}</span>
        )}
      </div>
      {active && !closed && (
        <Button variant="ghost" onClick={disable}>
          {t('停用技能')}
        </Button>
      )}
    </div>
  );
}

type PreviewRequest = {
  skillPreview?: SkillPreviewIntent | null;
  onSkillPreviewHandled?: (intent: SkillPreviewIntent) => void;
};

function useSkillDetails(
  { skillPreview, onSkillPreviewHandled }: PreviewRequest,
  catalog: ReturnType<typeof useSkillCatalog>,
  scope: SkillCatalogQuery | null,
  authorizationVersion: number | undefined,
  closed: boolean,
) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const handled = useRef<SkillPreviewIntent | null>(null);
  const { key, read, pending } = catalog;
  const consume = () => {
    if (!skillPreview || handled.current === skillPreview) return;
    handled.current = skillPreview;
    onSkillPreviewHandled?.(skillPreview);
  };
  // A manual tab or path change also cancels a preview waiting on a slow read.
  const clear = () => {
    consume();
    setMismatch(false);
    catalog.clear();
  };
  const inspect = (card: SkillCard | null, preview = false) => {
    if (read.status !== 'ready' || pending) return;
    const prior = read.view.activation?.card ?? null;
    const target = card ?? prior;
    if (!target) return;
    clear();
    setDetail({
      key,
      card: target,
      prior,
      change: preview || closed ? null : skillChange(read.view, scope, authorizationVersion, card),
    });
  };
  const receivePreview = useEffectEvent((intent: SkillPreviewIntent) => {
    if (intent !== skillPreview || handled.current === intent || read.status === 'loading') return;
    consume();
    // A retry after failure must not reopen the original choice.
    if (read.status !== 'ready') return;
    const card = resolveSkillPreview(intent, read.view, scope, authorizationVersion);
    if (!card || pending || detail) setMismatch(true);
    else inspect(card);
  });
  useEffect(() => {
    if (skillPreview) receivePreview(skillPreview);
  }, [skillPreview, read]);
  return { detail, mismatch, clear, inspect, close: () => setDetail(null) };
}

export type SkillTask = Pick<UserTaskView, 'view' | 'workspace' | 'projectGrant'>;
export function SkillsSettings({
  snapshot,
  taskId,
  currentTask,
  ...preview
}: PreviewRequest & {
  snapshot: DesktopSnapshot | null;
  taskId: string | null;
  currentTask: SkillTask | null;
}) {
  const [tab, setTab] = useState<'chat' | 'profile'>('chat');
  const container = useRef<HTMLDivElement>(null);
  const context = currentTask?.view.task.id === taskId ? currentTask : null;
  const task = context?.view.task ?? snapshot?.tasks.find(({ task }) => task.id === taskId)?.task;
  const title = task?.title || taskId || '';
  const closed = task ? ['ACCEPTED', 'CANCELLED'].includes(task.status) : false;
  const canReadProject = !globalSkillsOnly(task, context);
  const [path, setPath] = useState<string | null>(() => {
    const intent = preview.skillPreview;
    return taskId &&
      canReadProject &&
      intent?.taskId === taskId &&
      intent.path &&
      intent.authorizationVersion === task?.authorizationVersion &&
      ProjectPathSchema.safeParse(intent.path).success
      ? intent.path
      : null;
  });
  const scope = taskId && tab === 'chat' ? { taskId, path: canReadProject ? path : null } : null;
  const catalog = useSkillCatalog(scope, task?.authorizationVersion);
  const { key, read, pending, commit, feedback } = catalog;
  const { detail, mismatch, clear, inspect, close } = useSkillDetails(
    preview,
    catalog,
    scope,
    task?.authorizationVersion,
    closed,
  );
  const view = read.status === 'ready' ? read.view : null;
  const active = view?.activation?.card ?? null;
  const state =
    view && scope ? selectionState(view, scope, task?.authorizationVersion) : 'automatic';
  const reload = () => {
    clear();
    catalog.reload();
  };
  return (
    <SettingsPage className="st-skills" title={t('技能')}>
      <div className="skills-content" ref={container} onKeyDown={navigateIntegrationResults}>
        {taskId ? (
          <Segmented
            label={t('技能视图')}
            options={[
              { value: 'chat', label: t('当前对话') },
              { value: 'profile', label: t('个人技能') },
            ]}
            value={tab}
            onChange={(value) => {
              clear();
              setTab(value);
            }}
          />
        ) : (
          <p className="skills-note">
            {t('发送第一条消息后，即可为该对话选择内置、个人、项目或插件技能。')}
          </p>
        )}
        {scope && view && (
          <ChatSelection
            title={title}
            globalOnly={!canReadProject && !view.catalog.some((card) => card.owner === 'PROJECT')}
            state={state}
            active={active}
            closed={closed}
            inspect={() => inspect(active, true)}
            disable={() => inspect(null)}
          />
        )}
        {scope && canReadProject && (
          <ProjectScope
            path={path}
            apply={(value) => {
              clear();
              setPath(value);
            }}
          />
        )}
        {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
        {mismatch && <p role="alert">{t('未能核对技能来源或对话状态。请从当前目录重新选择。')}</p>}
        {read.status === 'loading' && <p role="status">{t('正在读取技能目录…')}</p>}
        {read.status === 'failed' && (
          <div className="skills-empty">
            <p role="alert">
              {scope
                ? t('未能读取此对话的技能目录和选择状态。请重试。')
                : t('未能读取个人技能。请重试。')}
            </p>
            <Button onClick={reload}>{t('重试')}</Button>
          </div>
        )}
        {view && (
          <SkillsList
            catalog={view.catalog}
            selected={state === 'selected' ? active : null}
            profile={!scope}
            inspectOnly={!scope || closed}
            inspect={inspect}
            reload={reload}
          />
        )}
      </div>
      {detail && (
        <SkillDialog
          detail={detail}
          chatTitle={title}
          closed={closed}
          stale={detail.key !== key || !view}
          busy={pending}
          close={() => {
            close();
            requestAnimationFrame(() => {
              if (document.activeElement === document.body)
                container.current
                  ?.querySelector<HTMLElement>(
                    'input[type="search"], [role="radio"][aria-checked="true"]',
                  )
                  ?.focus();
            });
          }}
          commit={commit}
        />
      )}
    </SettingsPage>
  );
}
