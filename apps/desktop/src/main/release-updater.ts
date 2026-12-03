import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app } from 'electron';
import type { AppUpdater, UpdateInfo } from 'electron-updater';
import {
  ReleasePlatformSchema,
  type ReleaseChannel,
  type ReleasePlatform,
} from '../../../../packages/contracts/src/desktop-update.js';
import { DesktopRelease } from '../../../../packages/control/src/desktop-release.js';
import {
  releaseFeedConfig,
  verifyReleaseManifest,
} from '../../../../packages/control/src/release-manifest.js';
import {
  replaceAppImage,
  verifyReleaseAsset,
} from '../../../../packages/control/src/release-asset.js';

type Feed = ReturnType<typeof releaseFeedConfig>;
type GenericProvider =
  typeof import('electron-updater/out/providers/GenericProvider.js').GenericProvider;

async function readManifest(url: URL): Promise<unknown> {
  const response = await fetch(url, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok || !response.body) throw new Error('RELEASE_FEED_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 64 * 1024) throw new Error('RELEASE_FEED_TOO_LARGE');
      chunks.push(item.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

async function latest(feed: Feed, platform: ReleasePlatform, channel: ReleaseChannel) {
  const url = new URL(`${channel}/${platform}.json`, feed.origin);
  return verifyReleaseManifest(await readManifest(url), feed.key, channel, platform);
}

function provider(
  GenericProvider: GenericProvider,
  feed: Feed,
  platform: ReleasePlatform,
  channel: ReleaseChannel,
) {
  return class SignedReleaseProvider extends GenericProvider {
    constructor(
      _config: unknown,
      updater: AppUpdater,
      runtime: ConstructorParameters<typeof GenericProvider>[2],
    ) {
      super(
        { provider: 'generic', url: new URL(`${channel}/`, feed.origin).href },
        updater,
        runtime,
      );
    }

    override async getLatestVersion(): Promise<UpdateInfo> {
      const { version, asset } = await latest(feed, platform, channel);
      return {
        version,
        files: [{ url: asset.filename, size: asset.bytes, sha512: asset.sha512 }],
        path: asset.filename,
        sha512: asset.sha512,
        releaseDate: new Date(0).toISOString(),
      };
    }
  };
}

export function createReleaseUpdater(input: { backupAndStop(directory: string): Promise<void> }) {
  const directory = join(app.getPath('userData'), 'updates');
  const runningVersion = app.getVersion();
  const configPath = join(process.resourcesPath, 'horae-release.json');
  const localUpdaterConfig = join(process.resourcesPath, 'horae-updater.yml');
  const platform = ReleasePlatformSchema.safeParse(`${process.platform}-${process.arch}`);
  if (
    !app.isPackaged ||
    !platform.success ||
    !existsSync(configPath) ||
    (process.platform === 'linux' && !process.env.APPIMAGE)
  )
    return new DesktopRelease(directory, runningVersion, 'stable');
  const feed = releaseFeedConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  if (!app.requestSingleInstanceLock()) throw new Error('RELEASE_APP_ALREADY_RUNNING');
  if (!existsSync(localUpdaterConfig) || (process.platform === 'win32' && !feed.windowsPublisher))
    throw new Error('RELEASE_UPDATER_CONFIG_UNAVAILABLE');
  // The updater and its CJS dependencies live in the packaged runtime beside app.asar.
  const requireRuntime = createRequire(join(process.resourcesPath, 'package.json'));
  const electronUpdater = requireRuntime('electron-updater') as typeof import('electron-updater');
  const { GenericProvider } = requireRuntime(
    'electron-updater/out/providers/GenericProvider.js',
  ) as { GenericProvider: GenericProvider };
  const updater = electronUpdater.autoUpdater;
  updater.updateConfigPath = localUpdaterConfig;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = true;
  updater.allowDowngrade = false;
  updater.disableDifferentialDownload = true;
  updater.disableWebInstaller = true;
  updater.logger = null;
  let stagedPath: string | undefined;

  return new DesktopRelease(directory, runningVersion, feed.channel, {
    async check(channel) {
      stagedPath = undefined;
      updater.allowPrerelease = channel === 'preview';
      updater.setFeedURL({
        provider: 'custom',
        updateProvider: provider(GenericProvider, feed, platform.data, channel),
      });
      const checked = await updater.checkForUpdates();
      if (!checked?.isUpdateAvailable) return null;
      const file = checked.updateInfo.files[0]!;
      return {
        version: checked.updateInfo.version,
        asset: { filename: file.url, bytes: file.size!, sha512: file.sha512 },
      };
    },
    async download(signal, onProgress) {
      const token = new electronUpdater.CancellationToken();
      const cancel = () => token.cancel();
      const progress = (event: { percent: number }) => onProgress(event.percent);
      signal.addEventListener('abort', cancel, { once: true });
      updater.on('download-progress', progress);
      try {
        signal.throwIfAborted();
        [stagedPath] = await updater.downloadUpdate(token);
        if (!stagedPath) throw new Error('RELEASE_DOWNLOAD_MISSING');
      } finally {
        signal.removeEventListener('abort', cancel);
        updater.off('download-progress', progress);
      }
    },
    latest: (channel) => latest(feed, platform.data, channel),
    backupAndStop: (destination) => input.backupAndStop(destination),
    async install(asset) {
      if (!stagedPath) throw new Error('RELEASE_DOWNLOAD_MISSING');
      if (process.platform === 'linux') {
        const target = process.env.APPIMAGE;
        if (!target) throw new Error('RELEASE_IMAGE_PATH_INVALID');
        await replaceAppImage(target, stagedPath, asset);
        app.relaunch({ execPath: target, args: process.argv.slice(1) });
        app.quit();
      } else {
        await verifyReleaseAsset(stagedPath, asset);
        updater.quitAndInstall(false, true);
      }
    },
  });
}
