import type { AppController } from './app.js';
import { ProjectEditor } from './navigation.js';
type createAppShellCommandsPorts = {
  perform: AppController['perform'];
  projectEditor: AppController['projectEditor'];
  setProjectId: AppController['setProjectId'];
  setProjectEditor: AppController['setProjectEditor'];
  setSelected: AppController['setSelected'];
  setScreen: AppController['setScreen'];
};
type createAppShellCommandsResult = {
  pickProjectRoot: NonNullable<Parameters<typeof ProjectEditor>[0]['onPickRoot']>;
  saveProject: NonNullable<Parameters<typeof ProjectEditor>[0]['onSave']>;
};
export function createAppShellCommands(
  props: createAppShellCommandsPorts,
): createAppShellCommandsResult {
  return {
    pickProjectRoot: () => {
      return window.horae.importNavigationProjectRoot();
    },
    saveProject: async (value) => {
      await props.perform('save-project', async () => {
        const saved = props.projectEditor
          ? await window.horae.updateNavigationProject({
              projectId: props.projectEditor.id,
              expectedRevision: props.projectEditor.revision,
              ...value,
            })
          : await window.horae.createNavigationProject({ id: crypto.randomUUID(), ...value });
        props.setProjectId(saved.id);
        props.setProjectEditor(undefined);
        props.setSelected(null);
        props.setScreen('chat');
      });
    },
  };
}
