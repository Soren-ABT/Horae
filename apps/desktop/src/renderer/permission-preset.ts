import {
  PERMISSION_PRESETS,
  type PermissionPresetId,
} from '../../../../packages/contracts/src/sandbox.js';
import { getPreferences } from './features/settings/preferences.js';

/** The engine's own default; seeding it would be a no-op write. */
const ENGINE_DEFAULT: PermissionPresetId = 'ask';

/**
 * Apply the device default preset to a task that was just created.
 *
 * Deliberately best-effort: a failed seed must never block the first send. The
 * task keeps whatever the kernel already gave it, and the header chip lets the
 * user set it by hand — a much better failure than a message that refuses to go
 * out because a preference could not be applied.
 *
 * `danger-full-access` is never seeded automatically. Accepting it requires the
 * warning dialog in the chip, and silently granting full access because of a
 * saved preference is exactly the kind of decision that has to stay explicit.
 */
export async function applyDefaultPermission(taskId: string): Promise<string | void> {
  try {
    const presetId = getPreferences().defaultPermissionPreset;
    if (presetId === ENGINE_DEFAULT) return;
    const preset = PERMISSION_PRESETS.find((item) => item.id === presetId);
    if (!preset || preset.id === 'full') return;
    await window.horae.setPermission({
      taskId,
      expectedRevision: 0,
      mode: preset.id,
      confirmed: false,
    });
  } catch {
    // Keep the kernel default; the chip still offers every preset.
    return '默认权限未应用，请在任务中核对。';
  }
}
