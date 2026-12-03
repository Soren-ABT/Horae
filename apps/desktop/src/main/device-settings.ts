import { app } from 'electron';
import { readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DesktopEvent } from '../../../../packages/contracts/src/desktop-events.js';
import {
  SETTINGS_LOCAL_KEYS,
  validateSettingsPatch,
} from '../../../../packages/contracts/src/settings-keys.js';
import type {
  SettingsPatchInput,
  SettingsResetResult,
} from '../../../../packages/contracts/src/settings.js';
import type { StorageUsage } from '../../../../packages/contracts/src/storage.js';
interface DeviceSettings {
  revision: number;
  values: Record<string, unknown>;
}
async function directoryBytes(target: string, limit = 20000): Promise<number> {
  let total = 0;
  let seen = 0;
  const queue = [target];
  while (queue.length > 0 && seen < limit) {
    const current = queue.pop();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const full = join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else {
        try {
          total += (await stat(full)).size;
        } catch {
          /* skip unreadable files */
        }
      }
    }
  }
  return total;
}
export class DeviceSettingsOwner {
  constructor(private readonly sendEvent: (event: DesktopEvent) => void) {}

  private mutations: Promise<void> = Promise.resolve();

  private mutate<T>(job: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(job);
    this.mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private settingsFile = () => resolve(app.getPath('userData'), 'settings.json');

  storageUsage = async (): Promise<StorageUsage> => {
    const userData = app.getPath('userData');
    const dataDir = process.env.HORAE_DATA_DIR ?? join(userData, 'runtime');
    const [runtimeBytes, cacheBytes, settingsBytes, userBytes] = await Promise.all([
      directoryBytes(dataDir),
      directoryBytes(join(userData, 'Cache')).then(
        async (cache) => cache + (await directoryBytes(join(userData, 'GPUCache'))),
      ),
      stat(this.settingsFile())
        .then((info) => info.size)
        .catch(() => 0),
      directoryBytes(userData),
    ]);
    const others = Math.max(0, userBytes - runtimeBytes - cacheBytes - settingsBytes);
    return {
      totalBytes: userBytes,
      items: [
        { key: 'runtime', label: '运行时数据', bytes: runtimeBytes },
        { key: 'cache', label: '界面缓存', bytes: cacheBytes },
        { key: 'settings', label: '设置与偏好', bytes: settingsBytes },
        { key: 'other', label: '其他', bytes: others },
      ],
      paths: { userData, dataDir },
    };
  };
  private settingsCache: DeviceSettings | null = null;

  loadSettings = async (): Promise<DeviceSettings> => {
    if (this.settingsCache) return this.settingsCache;
    try {
      const raw = await readFile(this.settingsFile(), 'utf8');
      const parsed = JSON.parse(raw) as DeviceSettings;
      if (!Number.isInteger(parsed.revision) || parsed.revision < 1)
        throw new Error('bad revision');
      if (!parsed.values || typeof parsed.values !== 'object') throw new Error('bad values');
      this.settingsCache = { revision: parsed.revision, values: parsed.values };
    } catch {
      this.settingsCache = { revision: 1, values: {} };
    }
    return this.settingsCache;
  };

  private writeSettings = async (next: DeviceSettings): Promise<DeviceSettings> => {
    const encoded = JSON.stringify(next, null, 2);
    if (encoded.length > 262_144) throw new Error('设置体积超出上限');
    const target = this.settingsFile();
    const temporary = target + '.tmp';
    await writeFile(temporary, encoded, 'utf8');
    await rename(temporary, target);
    this.settingsCache = next;
    return next;
  };

  /**
   * Merge one validated patch.
   *
   * `expectedRevision` makes the write a compare-and-swap. Without it, two pages
   * patching different keys at the same moment silently lose one update,
   * because the merge is a shallow spread over the whole file.
   */
  patchSettings = async (input: SettingsPatchInput): Promise<DeviceSettings> => {
    return this.mutate(async () => {
      const current = await this.loadSettings();
      if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
        const conflict = new Error('设置已被其他页面修改，请刷新后重试');
        Object.assign(conflict, { code: 'SETTINGS_VERSION_CONFLICT' });
        throw conflict;
      }
      const validated = validateSettingsPatch(input.patch);
      const next = await this.writeSettings({
        revision: current.revision + 1,
        values: { ...current.values, ...validated },
      });
      this.sendEvent({ type: 'settings.changed', payload: next });
      return next;
    });
  };

  exportSettings = async (): Promise<{ path: string }> => {
    const current = await this.loadSettings();
    const target = join(app.getPath('userData'), 'settings-export.json');
    await writeFile(
      target,
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          revision: current.revision,
          values: current.values,
        },
        null,
        2,
      ),
      'utf8',
    );
    return { path: target };
  };

  /**
   * Restore defaults.
   *
   * Clearing `settings.json` is not enough: four preference mirrors and three
   * panel widths live in renderer `localStorage`, which the main process cannot
   * reach. Returning the key list makes the reset actually complete instead of
   * leaving the old appearance and display name behind.
   */
  resetSettings = async (): Promise<SettingsResetResult> => {
    return this.mutate(async () => {
      const current = await this.loadSettings();
      const snapshot = await this.writeSettings({ revision: current.revision + 1, values: {} });
      this.sendEvent({ type: 'settings.changed', payload: snapshot });
      return { snapshot, clearLocalKeys: [...SETTINGS_LOCAL_KEYS] };
    });
  };
}
export function createDeviceSettings(
  sendEvent: (event: DesktopEvent) => void,
): DeviceSettingsOwner {
  return new DeviceSettingsOwner(sendEvent);
}
