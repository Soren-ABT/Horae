import type { AppController } from './app.js';
import { ConversationTitleMenu } from './conversation-title-menu.js';
type createAppHeaderCommandsPorts = { refresh: AppController['refresh'] };
type createAppHeaderCommandsResult = {
  updateConversation: NonNullable<Parameters<typeof ConversationTitleMenu>[0]['onUpdate']>;
};
export function createAppHeaderCommands(
  props: createAppHeaderCommandsPorts,
): createAppHeaderCommandsResult {
  return {
    updateConversation: async (input) => {
      await window.horae.updateConversation(input);
      await props.refresh();
    },
  };
}
