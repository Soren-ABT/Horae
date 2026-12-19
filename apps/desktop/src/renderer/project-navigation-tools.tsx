import { t } from './i18n.js';
import { useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Icon, type IconName } from './icons.js';
import { navigateMenu } from './ui/menu-navigation.js';
import './project-navigation-tools.css';

export type ProjectNavigationSort = 'updated' | 'manual';

type ProjectNavigationToolsProps = {
  sort: ProjectNavigationSort;
  onCreate: () => void;
  onSelectSort: (sort: ProjectNavigationSort) => void;
  onSetGroupsExpanded: (expanded: boolean) => void;
};

const branches = [
  { key: 'organize', title: '整理侧边栏', icon: 'panel-left' },
  { key: 'sort', title: '聊天排序方式', icon: 'sort' },
] as const;
type Branch = (typeof branches)[number]['key'];
const menuGlyphs = {
  sort: 'M7 4v15m-4-4 4 4 4-4m6 5V5m-4 4 4-4 4 4',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v5m8-5v5',
  grip: 'M8 5h.4m7.6 0h.4M8 12h.4m7.6 0h.4M8 19h.4m7.6 0h.4',
};
type MenuGlyph = keyof typeof menuGlyphs | IconName;
function ProjectMenuGlyph({ name }: { name: MenuGlyph }) {
  if (name !== 'sort' && name !== 'calendar' && name !== 'grip')
    return <Icon name={name} size={16} />;
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'grip' ? 3 : 1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={menuGlyphs[name]} />
    </svg>
  );
}
type Choice = { label: string; icon: MenuGlyph; action: () => void; checked?: boolean };

function getChoices(props: ProjectNavigationToolsProps): Record<Branch, Choice[]> {
  return {
    organize: [
      { label: t('展开所有分组'), icon: 'unfold', action: () => props.onSetGroupsExpanded(true) },
      { label: t('收起所有分组'), icon: 'fold', action: () => props.onSetGroupsExpanded(false) },
    ],
    sort: [
      {
        label: t('最近更新'),
        icon: 'calendar',
        checked: props.sort === 'updated',
        action: () => props.onSelectSort('updated'),
      },
      {
        label: t('手动排序'),
        icon: 'grip',
        checked: props.sort === 'manual',
        action: () => props.onSelectSort('manual'),
      },
    ],
  };
}

function ProjectToolButtons({
  id,
  trigger,
  expanded,
  onCreate,
  onOpenKey,
}: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  expanded: boolean;
  onCreate: () => void;
  onOpenKey: (last: boolean) => void;
}) {
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="project-navigation-tool"
        aria-label={t('选项')}
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
        {...{ interestfor: id + '-options-tip' }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          event.stopPropagation();
          onOpenKey(event.key === 'ArrowUp');
          if (!document.getElementById(id)?.matches(':popover-open')) event.currentTarget.click();
        }}
      >
        <Icon name="sliders" size={16} />
      </button>
      <button
        type="button"
        className="project-navigation-tool"
        aria-label={t('新建项目')}
        {...{ interestfor: id + '-create-tip' }}
        onClick={onCreate}
      >
        <Icon name="folder-add" size={17} />
      </button>
      <span
        id={id + '-options-tip'}
        role="tooltip"
        popover="hint"
        className="project-navigation-tip"
        onBeforeToggle={(event) => {
          if (event.newState === 'open' && document.getElementById(id)?.matches(':popover-open'))
            event.preventDefault();
        }}
      >
        {t('选项')}
      </span>
      <span
        id={id + '-create-tip'}
        role="tooltip"
        popover="hint"
        className="project-navigation-tip"
      >
        {t('新建项目')}
      </span>
    </>
  );
}

export function ProjectNavigationTools(props: ProjectNavigationToolsProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const openLast = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [activeBranch, setActiveBranch] = useState<Branch | null>(null);
  const choices = getChoices(props);
  const submenu = (key: Branch) => document.getElementById(id + '-' + key);
  const branchTrigger = (key: Branch) => document.getElementById(id + '-button-' + key);
  const dismiss = () => {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  function openBranch(key: Branch, focus: boolean) {
    const menu = submenu(key);
    const anchor = branchTrigger(key);
    if (!menu || !anchor) return;
    if (activeBranch && activeBranch !== key) submenu(activeBranch)?.hidePopover();
    if (!menu.matches(':popover-open')) menu.showPopover({ source: anchor });
    setActiveBranch(key);
    if (focus) menu.querySelector('button')?.focus({ preventScroll: true });
  }
  function onMenuKey(event: KeyboardEvent<HTMLElement>, key?: Branch) {
    if (event.key === 'Tab') {
      dismiss();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      const child = key ?? activeBranch;
      if (!child) return dismiss();
      submenu(child)?.hidePopover();
      setActiveBranch(null);
      branchTrigger(child)?.focus({ preventScroll: true });
    } else navigateMenu(event);
  }
  return (
    <div className="project-navigation-tools">
      <ProjectToolButtons
        id={id}
        trigger={trigger}
        expanded={expanded}
        onCreate={props.onCreate}
        onOpenKey={(last) => {
          openLast.current = last;
        }}
      />
      <div
        id={id}
        ref={panel}
        popover="auto"
        className="project-navigation-popover"
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return;
          const open = event.newState === 'open';
          setExpanded(open);
          if (open) {
            const menu = event.currentTarget.querySelector('[role="menu"]');
            menu
              ?.querySelector<HTMLButtonElement>(
                openLast.current ? 'button:last-child' : 'button:first-child',
              )
              ?.focus({ preventScroll: true });
            openLast.current = false;
          } else setActiveBranch(null);
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            event.relatedTarget !== trigger.current &&
            !event.currentTarget.contains(event.relatedTarget)
          )
            event.currentTarget.hidePopover();
        }}
      >
        <div role="menu" aria-label={t('项目选项')} onKeyDown={(event) => onMenuKey(event)}>
          {branches.map(({ key, title, icon }) => (
            <button
              key={key}
              id={id + '-button-' + key}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-haspopup="menu"
              aria-controls={id + '-' + key}
              aria-expanded={activeBranch === key}
              onClick={() => openBranch(key, true)}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') openBranch(key, false);
              }}
              onFocus={() => {
                if (activeBranch && activeBranch !== key) submenu(activeBranch)?.hidePopover();
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                event.stopPropagation();
                openBranch(key, true);
              }}
            >
              <ProjectMenuGlyph name={icon} />
              <span>{title}</span>
              <Icon name="chevron" size={14} />
            </button>
          ))}
        </div>
        {branches.map(({ key, title }) => (
          <div
            key={key}
            id={id + '-' + key}
            popover="auto"
            role="menu"
            aria-label={title}
            className="project-navigation-popover project-navigation-submenu"
            onKeyDown={(event) => onMenuKey(event, key)}
            onToggle={(event) => {
              if (event.newState === 'closed')
                setActiveBranch((previous) => (previous === key ? null : previous));
            }}
          >
            {choices[key].map(({ label, action, checked, icon }) => (
              <button
                key={label}
                type="button"
                role={checked === undefined ? 'menuitem' : 'menuitemradio'}
                aria-checked={checked}
                tabIndex={-1}
                onClick={() => {
                  dismiss();
                  action();
                }}
              >
                <ProjectMenuGlyph name={icon} />
                <span>{label}</span>
                {checked && <Icon name="check" size={16} />}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
