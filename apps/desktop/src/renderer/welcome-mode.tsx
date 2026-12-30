import { Icon, type IconName } from './icons.js';
import { t } from './i18n.js';
import { modes, type WorkMode } from './presentation.js';
import { Segmented } from './ui/index.js';

export const workModeDetails = {
  coding: {
    label: '编程',
    icon: 'code',
    prompt: '描述要构建或修复的功能。用 / 查看操作，@ 引用资料',
  },
  research: {
    label: '研究',
    icon: 'book-open',
    prompt: '提出问题或拖入论文。用 / 查看操作，@ 引用资料',
  },
  general: {
    label: '通用',
    icon: 'compose',
    prompt: '描述你想完成的事。用 / 查看操作，@ 引用资料',
  },
} satisfies Record<WorkMode, { label: string; icon: IconName; prompt: string }>;

export const welcomePrompt = (mode: WorkMode) => t(workModeDetails[mode].prompt);

/** The same three sheets change places. Only the heading changes identity. */
export function WelcomeIdentity({
  mode,
  projectName,
  reconciling,
}: {
  mode: WorkMode;
  projectName?: string | undefined;
  reconciling: boolean;
}) {
  const index = modes.findIndex(({ id }) => id === mode);
  return (
    <>
      <div className="welcome-symbol" aria-hidden="true">
        {modes.map(({ id }, i) => (
          <span
            className="mode-sheet"
            key={id}
            data-depth={(i - index + modes.length) % modes.length}
          >
            <Icon name={workModeDetails[id].icon} size={26} />
          </span>
        ))}
      </div>
      <h1 title={projectName} aria-live="polite" aria-atomic="true">
        <span className="welcome-phrase" key={mode}>
          {reconciling ? (
            t('继续核对原提交的任务')
          ) : projectName ? (
            <>
              {mode === 'research'
                ? t('想在')
                : mode === 'general'
                  ? t('今天想为')
                  : t('我们应该在')}
              <bdi>{projectName}</bdi>
              {mode === 'research'
                ? t('中探索什么问题？')
                : mode === 'general'
                  ? t('做些什么？')
                  : t('中做些什么？')}
            </>
          ) : (
            {
              coding: t('我们要构建什么？'),
              research: t('今天，想探索什么问题？'),
              general: t('有什么我可以帮你？'),
            }[mode]
          )}
        </span>
      </h1>
    </>
  );
}

export function WelcomeMode({
  mode,
  disabled,
  onChange,
}: {
  mode: WorkMode;
  disabled: boolean;
  onChange: (mode: WorkMode) => void;
}) {
  return (
    <Segmented
      label={t('新聊天工作模式')}
      className="welcome-mode"
      value={mode}
      disabled={disabled}
      options={modes.map(({ id, title, description }) => ({
        value: id,
        label: t(workModeDetails[id].label),
        icon: workModeDetails[id].icon,
        description: title + ' · ' + t(description),
      }))}
      onChange={onChange}
    />
  );
}
