import type { AppController } from './app.js';
import { ModelTaskForm } from './model-task.js';
import { RunPresetSettings } from './run-presets.js';
import { NewTask } from './views.js';
type createModelSettingsContentCommandsPorts = {
  perform: AppController['perform'];
  navigation: AppController['navigation'];
};
type createModelSettingsContentCommandsResult = {
  savePreset: NonNullable<Parameters<typeof RunPresetSettings>[0]['onSave']>;
  deletePreset: NonNullable<Parameters<typeof RunPresetSettings>[0]['onDelete']>;
  selectDefaultPreset: NonNullable<Parameters<typeof RunPresetSettings>[0]['onDefault']>;
};
export function createModelSettingsContentCommands(
  props: createModelSettingsContentCommandsPorts,
): createModelSettingsContentCommandsResult {
  return {
    savePreset: async (input) => {
      await props.perform('save-preset', () => window.horae.saveRunPreset(input));
    },
    deletePreset: async (preset) => {
      await props.perform('delete-preset', () =>
        window.horae.deleteRunPreset({
          presetId: preset.id,
          expectedRevision: preset.revision,
        }),
      );
    },
    selectDefaultPreset: async (id) => {
      await props.perform('default-preset', () =>
        window.horae.updateNavigationPreferences({
          expectedRevision: props.navigation.preferences.revision,
          defaultPresetId: id,
        }),
      );
    },
  };
}

type createAppSettingsRouteCommandsPorts = {
  perform: AppController['perform'];
  setSelected: AppController['setSelected'];
  setScreen: AppController['setScreen'];
};
type createAppSettingsRouteCommandsResult = {
  createSampleTask: NonNullable<Parameters<typeof NewTask>[0]['onCreate']>;
  createModelTask: NonNullable<Parameters<typeof ModelTaskForm>[0]['onCreate']>;
};
export function createAppSettingsRouteCommands(
  props: createAppSettingsRouteCommandsPorts,
): createAppSettingsRouteCommandsResult {
  return {
    createSampleTask: async (mode, title, budgetLimit) => {
      await props.perform('sample-create', async () => {
        const task = await window.horae.createTask({
          mode,
          budgetLimit,
          ...(title.trim() ? { title: title.trim() } : {}),
        });
        props.setSelected(task.task.id);
        props.setScreen('chat');
      });
    },
    createModelTask: async (input) => {
      await props.perform('model-test-create', async () => {
        const task = await window.horae.createModelTask(input);
        props.setSelected(task.task.id);
        props.setScreen('chat');
      });
    },
  };
}
