import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { durableJson } from './files.js';

export const upgradeBackupMarker = 'upgrade-origin.json';

export function upgradeProfileIdentity(directory: string): string {
  const physical = realpathSync(directory);
  return createHash('sha256')
    .update(process.platform === 'win32' ? physical.toLowerCase() : physical)
    .digest('hex');
}

export function markUpgradeBackup(backup: string, profile: string): void {
  durableJson(join(backup, upgradeBackupMarker), {
    format: 1,
    profile: upgradeProfileIdentity(profile),
  });
}
