import { useId, useState, type ComponentProps, type RefObject } from 'react';
import { Icon } from '../../icons.js';
import { t } from '../../i18n.js';
import type { SettingsSection } from '../../settings-registry.js';
import type { Mode } from '../../../shared/types.js';
import type { AttachmentDraftController } from '../../attachments-ui.js';
import { composerReference, type ReferenceMatch } from './composer-reference.js';
import { useReferenceOptions, type EditorOption } from './reference-options.js';
import { ChatInput } from './chat-ui.js';
import type { ComposerEntry } from './composer-controls.js';
import {
  actionIndex,
  composerCommand,
  composerDirectory,
  matchingActions,
  selectedAction,
} from './composer-command.js';
import { useDirectoryOptions, type DirectoryTaskRef } from './directory-options.js';
import { useCommandGeometry } from './command-geometry.js';
import './command-input.css';

type CommandInputProps = Omit<ComponentProps<typeof ChatInput>, 'onChange' | 'value'> & {
  value: string;
  onValue: (next: string) => void;
  attachments: AttachmentDraftController;
  mode: Mode;
  task?: DirectoryTaskRef;
  entries: (draft: string) => ComposerEntry[];
  openSettings: (section: SettingsSection) => void;
};

function editorActions(form: HTMLFormElement | null) {
  const result: ComposerEntry[] = [];
  const trigger = (
    name: string,
    command: string,
    label: string,
    description: string,
    icon: ComposerEntry['icon'],
  ) => {
    const button = form?.elements.namedItem('composer-' + name);
    if (!(button instanceof HTMLButtonElement)) return;
    result.push({
      command,
      label,
      description: button.getAttribute('aria-description') ?? description,
      icon,
      disabled: button.disabled,
      action: () => button.click(),
    });
  };
  trigger('model', 'model', t('选择模型'), t('查看模型列表'), 'small-model');
  trigger('mode', 'team', t('协作方式'), t('选择单执行者或协作'), 'cluster');
  trigger('approval', 'permissions', t('权限与审批'), t('查看当前授权'), 'shield');
  return result;
}

type Match = { value: string; chosen?: string } & (
  | ReferenceMatch
  | NonNullable<ReturnType<typeof composerDirectory>>
  | { source: 'commands'; query: string; draft: string; toolbar: ComposerEntry[] }
);

function inputMatch(target: HTMLTextAreaElement): Match | null {
  const { value, selectionStart, selectionEnd } = target;
  const action = composerCommand(value, selectionStart, selectionEnd);
  if (action) return { ...action, value, source: 'commands', toolbar: editorActions(target.form) };
  const directory = composerDirectory(value, selectionStart, selectionEnd);
  if (directory) return { ...directory, value };
  const reference = composerReference(value, selectionStart, selectionEnd);
  return reference && { ...reference, value };
}

function CommandOptions({
  id,
  list,
  actions,
  selected,
  highlight,
  choose,
  source,
}: {
  id: string;
  list: RefObject<HTMLDivElement | null>;
  source: Match['source'];
  actions: EditorOption[];
  selected: number;
  highlight: (index: number) => void;
  choose: (action: ComposerEntry) => void;
}) {
  return (
    <div
      className="composer-command-menu"
      data-source={source}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        className="composer-command-list"
        ref={list}
        role="listbox"
        id={id}
        aria-label={
          source === 'commands'
            ? t('输入框操作')
            : source === 'skills'
              ? t('查找技能')
              : source === 'mcp'
                ? t('本对话已授权工具')
                : source === 'instructions'
                  ? t('引用 Agent 指令')
                  : t('引用资料')
        }
      >
        {actions.map((action, index) => (
          <button
            type="button"
            role="option"
            tabIndex={-1}
            key={action.command}
            id={id + '-' + index}
            aria-selected={index === selected}
            aria-disabled={!!action.disabled}
            disabled={!!action.disabled}
            title={action.description}
            onPointerMove={(event) => {
              if (event.pointerType !== 'touch' && !action.disabled && index !== selected)
                highlight(index);
            }}
            onClick={() => choose(action)}
          >
            <Icon name={action.icon} size={16} />
            <strong>{action.label}</strong>
            <small>{action.description !== action.label ? action.description : ''}</small>
            <kbd>{action.badge ?? '/' + action.command}</kbd>
          </button>
        ))}
      </div>
      <div className="composer-command-help" aria-hidden="true">
        <span>
          <kbd>↑ ↓</kbd> {t('选择')}
        </span>
        {selected >= 0 && (
          <span>
            <kbd>Enter</kbd>{' '}
            {source === 'library' || source === 'instructions' ? t('选择引用') : t('打开')}
          </span>
        )}
        <span>
          <kbd>Esc</kbd> {t('保留原文')}
        </span>
        {selected >= 0 && (
          <span>
            {selected + 1} / {actions.length}
          </span>
        )}
      </div>
    </div>
  );
}

function commandOptions(
  match: Extract<Match, { source: 'commands' }>,
  entries: CommandInputProps['entries'],
  openSettings: CommandInputProps['openSettings'],
): EditorOption[] {
  const actions = matchingActions<EditorOption>(
    [
      ...entries(match.draft),
      ...match.toolbar,
      {
        command: 'keys',
        label: t('键盘快捷键'),
        description: t('查看键盘快捷键'),
        icon: 'keyboard',
        action: () => openSettings('shortcuts'),
      },
    ],
    match.query,
  );
  if (actions.length) return actions;
  return [
    {
      command: 'notice',
      label: t('未找到匹配的操作'),
      description: t('按 Esc 保留原文'),
      badge: 'Esc',
      icon: 'search',
      disabled: true,
      action: () => {},
    },
  ];
}

/** Virtual focus keeps the native text selection, IME and normal undo behaviour in the editor. */
export function CommandInput({
  value,
  onValue,
  entries,
  openSettings,
  onKeyDown,
  mode,
  task,
  attachments,
  ...input
}: CommandInputProps) {
  const id = useId();
  const [match, setMatch] = useState<Match | null>(null);
  const current = match?.value === value && !input.readOnly && !input.disabled ? match : null;
  const reference =
    current && (current.source === 'library' || current.source === 'instructions') ? current : null;
  const directory =
    current && (current.source === 'skills' || current.source === 'mcp') ? current : null;
  const options = useDirectoryOptions(directory, task, openSettings);
  const references = useReferenceOptions({
    match: reference,
    mode,
    attachments,
    maxLength: input.maxLength ?? 32768,
    insert: onValue,
    openSettings: () => openSettings('agentMd'),
    showRules: () => {
      if (!reference) return;
      const next = reference.draft + '@#';
      onValue(next);
      setMatch({ source: 'instructions', query: '', draft: reference.draft, value: next });
    },
  });
  const actions =
    current?.source === 'commands'
      ? commandOptions(current, entries, openSettings)
      : directory
        ? options
        : references;
  const open = !!actions.length;
  const selected = selectedAction(actions, current?.chosen);
  const { list, field } = useCommandGeometry(open, selected, current?.query, current?.source);
  const highlight = (index: number) => {
    const item = actions[index];
    if (current && item?.command && !item.disabled) setMatch({ ...current, chosen: item.command });
  };
  const choose = (item: ComposerEntry | undefined) => {
    const editor = field.current;
    if (
      !item ||
      item.disabled ||
      !current ||
      editor?.value !== current.value ||
      editor.selectionStart !== current.value.length ||
      editor.selectionEnd !== editor.selectionStart
    )
      return;
    setMatch(null);
    if (current.source === 'commands' || directory) onValue(current.draft);
    item.action();
  };
  return (
    <>
      <ChatInput
        {...input}
        ref={field}
        value={value}
        aria-autocomplete="list"
        aria-controls={open ? id : undefined}
        aria-activedescendant={open && selected >= 0 ? id + '-' + selected : undefined}
        onBlur={() => setMatch(null)}
        onCompositionStart={() => setMatch(null)}
        onCompositionEnd={(event) => {
          // Chromium emits its last input while isComposing is still true.
          // Only committed text can read a directory or open a completion.
          const target = event.currentTarget;
          setMatch(event.data && document.activeElement === target ? inputMatch(target) : null);
        }}
        onChange={(event) => {
          const target = event.currentTarget;
          const { inputType, isComposing } = event.nativeEvent as InputEvent;
          const direct = [
            'insertText',
            'insertCompositionText',
            'insertFromComposition',
            'deleteContentBackward',
          ].includes(inputType);
          setMatch(
            direct && !isComposing && document.activeElement === target ? inputMatch(target) : null,
          );
          onValue(target.value);
        }}
        onSelect={(event) => {
          if (!current) return;
          const { selectionStart, selectionEnd } = event.currentTarget;
          if (selectionStart !== value.length || selectionEnd !== selectionStart) setMatch(null);
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          if (
            !open ||
            !current ||
            event.altKey ||
            event.shiftKey ||
            ((event.ctrlKey || event.metaKey) && event.key !== 'Enter')
          )
            return onKeyDown?.(event);
          const { key } = event;
          if (!['ArrowUp', 'ArrowDown', 'Escape', 'Enter'].includes(key)) return onKeyDown?.(event);
          event.preventDefault();
          event.stopPropagation();
          if (key === 'Escape') {
            if (!event.repeat) setMatch(null);
          } else if (key === 'Enter') {
            if (!event.repeat && !event.ctrlKey && !event.metaKey) choose(actions[selected]);
          } else highlight(actionIndex(actions, selected, key === 'ArrowUp' ? -1 : 1));
        }}
      />
      {open && current && (
        <CommandOptions
          id={id}
          list={list}
          source={current.source}
          actions={actions}
          selected={selected}
          highlight={highlight}
          choose={choose}
        />
      )}
    </>
  );
}
