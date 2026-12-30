import { createElement } from 'react';
import { t } from './i18n.js';
import { deferredView } from './ui/deferred-view.js';

// Pointer, keyboard, navigation and restore share bundled assets only.
export const { View: UserTaskWorkspace, prepare: prepareWorkspace } = deferredView(
  () => import('./user-workspace.js').then((module) => module.UserTaskWorkspace),
  () => createElement('div', { className: 'loading-state', role: 'status' }, t('正在读取聊天…')),
);
