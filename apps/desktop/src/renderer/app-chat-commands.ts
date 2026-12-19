import type { AppController } from './app.js';
import { canReconcileModel } from './presentation.js';
import { ChatWelcome } from './welcome.js';
type createLegacyTaskViewCommandsPorts = {
  perform: AppController['perform'];
  view: AppController['view'];
};
type createLegacyTaskViewCommandsResult = {
  runLegacyTask: () => void;
  cancelLegacyTask: () => void;
  reviseLegacyTask: () => void;
};
export function createLegacyTaskViewCommands(
  props: createLegacyTaskViewCommandsPorts,
): createLegacyTaskViewCommandsResult {
  return {
    runLegacyTask: () => {
      const { view } = props;
      if (!view) return;
      return void props.perform('sample-run', () =>
        canReconcileModel(view)
          ? window.horae.reconcileModelTask(view.task.id)
          : window.horae.runTask(view.task.id),
      );
    },
    cancelLegacyTask: () => {
      const { view } = props;
      if (!view) return;
      return void props.perform('cancel-legacy', () => window.horae.cancelTask(view.task.id));
    },
    reviseLegacyTask: () => {
      const { view } = props;
      if (!view) return;
      return void props.perform('revise-legacy', () => window.horae.reviseTask(view.task.id));
    },
  };
}

type createChatRouteContentCommandsPorts = {
  firstSend: AppController['firstSend'];
  perform: AppController['perform'];
  setResources: AppController['setResources'];
  resources: AppController['resources'];
};
type createChatRouteContentCommandsResult = {
  saveWelcomePreferences: NonNullable<Parameters<typeof ChatWelcome>[0]['onResourcePreferences']>;
};
export function createChatRouteContentCommands(
  props: createChatRouteContentCommandsPorts,
): createChatRouteContentCommandsResult {
  return {
    saveWelcomePreferences: async (patch) => {
      const { resources } = props;
      if (!resources || props.firstSend) return false;
      const { revision, ...preferences } = resources.preferences;
      let saved = false;
      await props.perform('resource-preferences', async () => {
        props.setResources(
          await window.horae.saveResourcePreferences({
            ...preferences,
            ...patch,
            expectedRevision: revision,
          }),
        );
        saved = true;
      });
      return saved;
    },
  };
}
