import { useSyncExternalStore } from 'react';
import { common } from './locales/common.js';
import { shell } from './locales/shell.js';
import { settings } from './locales/settings.js';
import { pages } from './locales/pages.js';
import { library } from './locales/library.js';
import { integrations } from './locales/integrations.js';
import { research } from './locales/research.js';
import { operations } from './locales/operations.js';
import { extra } from './locales/extra.js';
import { writing } from './locales/writing.js';
import { narrative } from './locales/narrative.js';
import { toolDetail } from './locales/tool-detail.js';
import { inspector } from './locales/inspector.js';
import { globalMemory } from './locales/global-memory.js';
import { sessionGoals } from './locales/session-goals.js';

export type InterfaceLanguage = 'zh-CN' | 'en-US';
export type LanguageChoice = InterfaceLanguage | 'system';
const storageKey = 'horae.interface-language.v1';
const catalog = new Map(
  Object.entries({
    ...common,
    ...globalMemory,
    ...sessionGoals,
    ...research,
    ...operations,
    ...library,
    ...integrations,
    ...pages,
    ...inspector,
    ...narrative,
    ...toolDetail,
    ...writing,
    ...extra,
    ...settings,
    ...shell,
  }),
);
const subscribers = new Set<() => void>();

export function resolveLanguage(choice: LanguageChoice, system: string): InterfaceLanguage {
  if (choice !== 'system') return choice;
  return /^zh(?:-|$)/i.test(system) ? 'zh-CN' : 'en-US';
}
function preference(input: unknown): LanguageChoice {
  return input === 'en-US' || input === 'system' ? input : 'zh-CN';
}
function readLanguage(): LanguageChoice {
  try {
    return preference(localStorage.getItem(storageKey));
  } catch {
    return 'zh-CN';
  }
}

let choice = readLanguage();
export function locale(): InterfaceLanguage {
  return resolveLanguage(choice, typeof navigator === 'undefined' ? 'zh-CN' : navigator.language);
}

/** Use only with UI messages. User text stays outside the lookup and is interpolated once. */
export function t(message: string, values?: Record<string, string | number>): string {
  const template = locale() === 'en-US' ? (catalog.get(message) ?? message) : message;
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (original, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : original,
  );
}

function publish(next: LanguageChoice) {
  choice = next;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale();
    document.title = t('Horae · 长任务工作台');
  }
  for (const notify of subscribers) notify();
}

export function setInterfaceLanguage(next: LanguageChoice) {
  publish(preference(next));
  try {
    localStorage.setItem(storageKey, choice);
  } catch {
    /* The selection still works in a window without persistent storage. */
  }
}

function subscribe(onChange: () => void) {
  subscribers.add(onChange);
  return () => {
    subscribers.delete(onChange);
  };
}
const snapshot = () => choice + '/' + locale();
export function useInterfaceLanguage() {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return choice;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  publish(choice);
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey) publish(preference(event.newValue));
  });
  window.addEventListener('languagechange', () => {
    if (choice === 'system') publish(choice);
  });
}
