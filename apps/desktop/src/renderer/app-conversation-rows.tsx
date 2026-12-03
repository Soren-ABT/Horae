import React from 'react';
import type { NavigationSnapshot } from '../../../../packages/contracts/src/navigation.js';
import type { AppController } from './app.js';
import {
  ConversationActions,
  conversationDragType,
  type ConversationReorder,
} from './navigation.js';
type Ports = Pick<
  AppController,
  'selected' | 'screen' | 'navigation' | 'taskStatuses' | 'selectConversation' | 'perform'
>;
export function createAppConversationRows({
  selected,
  screen,
  navigation,
  taskStatuses,
  selectConversation,
  perform,
}: Ports): (
  item: NavigationSnapshot['conversations'][number],
  reorder?: ConversationReorder,
) => React.JSX.Element {
  return (item, reorder) => (
    <div
      className={
        'conversation-row' + (selected === item.taskId && screen === 'chat' ? ' selected' : '')
      }
      key={item.taskId}
      onDragOver={
        reorder &&
        ((event) => {
          if (event.dataTransfer.types.includes(conversationDragType)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
          }
        })
      }
      onDrop={
        reorder &&
        ((event) => {
          const source = event.dataTransfer.getData(conversationDragType);
          if (source) {
            event.preventDefault();
            reorder.dropBefore(source);
          }
        })
      }
      onContextMenu={(event) => {
        if (event.target instanceof Element && event.target.closest('input, [role="menu"]')) return;
        const trigger =
          event.currentTarget.querySelector<HTMLButtonElement>('.sidebar-menu-trigger');
        if (!trigger) return;
        event.preventDefault();
        if (!event.currentTarget.querySelector('[role="menu"]:popover-open')) {
          trigger.focus({ preventScroll: true });
          trigger.click();
        }
      }}
    >
      <span
        className={
          'conversation-state' + (taskStatuses[item.taskId] === 'RUNNING' ? ' is-running' : '')
        }
      />
      <ConversationActions
        conversation={item}
        reorder={reorder}
        project={navigation.projects.find((project) => project.id === item.projectId)}
        current={selected === item.taskId && screen === 'chat'}
        onSelect={() => selectConversation(item.taskId)}
        onUpdate={async (input) => {
          await perform(
            'organize-chat',
            () => window.horae.updateConversation(input),
            'navigation',
          );
        }}
      />
    </div>
  );
}
