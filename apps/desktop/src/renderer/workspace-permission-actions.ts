import {
  PERMISSION_PRESETS,
  type SelectablePermissionPreset,
} from '../../../../packages/contracts/src/sandbox.js';
import type { UserWorkspaceController } from './user-workspace.js';

type Ports = Pick<UserWorkspaceController, 'view' | 'permission' | 'perform'>;

export function createWorkspacePermissionActions({ view, permission, perform }: Ports): {
  selectPreset: (next: SelectablePermissionPreset) => void;
} {
  return {
    selectPreset(next) {
      const preset = PERMISSION_PRESETS.find((item) => item.id === next);
      if (!preset || !permission.view || preset.id === permission.view.preset) return;
      const current = permission.view;
      void perform('permission-preset', async () => {
        await window.horae.setPermission({
          taskId: view.task.id,
          expectedRevision: current.revision,
          mode: preset.id,
          confirmed: preset.id === 'full',
        });
        await permission.refresh();
      });
    },
  };
}
