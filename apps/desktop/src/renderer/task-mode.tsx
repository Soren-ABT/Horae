import type { Mode } from '../shared/types.js';
import { t } from './i18n.js';
import { Icon } from './icons.js';
import { modePresentation, modes, type WorkMode } from './presentation.js';
import { Segmented } from './ui/index.js';
import { workModeDetails } from './welcome-mode.js';
import type { UserWorkspaceController } from './user-workspace.js';
import './task-mode.css';

type HandoffPorts = Pick<UserWorkspaceController, 'openPanel' | 'setHandoffOpen'>;

/** Open the existing form. Only its explicit confirmation can migrate a task. */
export function showTaskHandoff({ openPanel, setHandoffOpen }: HandoffPorts) {
  openPanel('models');
  setHandoffOpen(true);
  const origin = document.activeElement;
  requestAnimationFrame(() => {
    const current = document.activeElement;
    const panel = document.querySelector<HTMLElement>(
      '.dock-panel:not([inert]) .task-handoff details[open]',
    );
    if (!panel || !panel.checkVisibility({ visibilityProperty: true })) return;
    if (
      current &&
      current !== document.body &&
      current !== origin &&
      !current.closest('.dock-panel [role="tab"]')
    )
      return;
    const control =
      panel.querySelector<HTMLElement>('.handoff-mode .is-selected:enabled, select:enabled') ??
      panel.querySelector('summary');
    control?.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'start', behavior: 'instant' });
  });
}

export function TaskModeButton({ mode, onOpen }: { mode: Mode; onOpen: () => void }) {
  const item = modePresentation(mode);
  const detail =
    mode === 'reasoning'
      ? { label: '历史推理任务', icon: 'reasoning' as const }
      : workModeDetails[mode];
  const label = t(detail.label);
  const hint = t('当前模式：{name}', { name: t(item.title) }) + ' · ' + t('查看模式与交接');
  return (
    <button
      type="button"
      className="task-mode-link"
      data-work-mode={mode}
      title={hint}
      aria-label={t('当前对话模式 · {mode}', { mode: label })}
      aria-description={t('查看模式与交接')}
      onClick={onOpen}
    >
      <Icon name={detail.icon} size={16} />
      <span>{label}</span>
    </button>
  );
}

export function TaskModeChoice({
  current,
  value,
  onChange,
  disabled,
}: {
  current: Mode;
  value: WorkMode | null;
  onChange: (mode: WorkMode) => void;
  disabled: boolean;
}) {
  const target = modePresentation(value ?? current);
  const source = modePresentation(current);
  return (
    <div className="handoff-mode" data-work-mode={value ?? current}>
      <Segmented<WorkMode>
        label={t('接续工作领域')}
        value={value}
        onChange={onChange}
        disabled={disabled}
        className="handoff-mode-options"
        options={modes.map(({ id, title, description }) => ({
          value: id,
          label: t(workModeDetails[id].label),
          icon: workModeDetails[id].icon,
          description: title + ' · ' + t(description),
        }))}
      />
      <p className="handoff-preview" role="status" aria-atomic="true">
        <strong>
          {value && current !== value ? t(source.title) + ' → ' : ''}
          {t(target.title)}
        </strong>
        <span>{t(target.description)}</span>
      </p>
    </div>
  );
}
