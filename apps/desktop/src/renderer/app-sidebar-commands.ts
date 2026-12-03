import type { NavigationProject } from '../../../../packages/contracts/src/navigation.js';
import type { AppController } from './app.js';
type createProjectNavigationItemCommandsPorts = {
  perform: AppController['perform'];
  item: NavigationProject;
};
type createProjectNavigationItemCommandsResult = { deleteProject: () => void };
export function createProjectNavigationItemCommands(
  props: createProjectNavigationItemCommandsPorts,
): createProjectNavigationItemCommandsResult {
  return {
    deleteProject: () => {
      return void props.perform(
        'delete-project',
        () =>
          window.horae.deleteNavigationProject({
            projectId: props.item.id,
            expectedRevision: props.item.revision,
          }),
        'navigation',
      );
    },
  };
}
