import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron } from '@playwright/test';
import { expect, test } from 'vitest';
import { createDesktopController } from '../dist/packages/control/src/index.js';
import { CredentialVault } from '../dist/packages/control/src/vault.js';
import { verifyBackup } from '../packages/storage/src/backup-restore.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { loadSchema1 } from './fixtures/storage-upgrade-schema1.js';

const executable = process.env.HORAE_B6_PACKAGED_EXE;
const exec = promisify(execFile);

async function stopPackagedApp(desktop: Awaited<ReturnType<typeof _electron.launch>>) {
  const child = desktop.process();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const signal = new AbortController();
  const exited = once(child, 'exit').then(() => true);
  void desktop.evaluate(({ app }) => app.quit()).catch(() => {});
  try {
    const graceful = await Promise.race([exited, delay(8000, false, { signal: signal.signal })]);
    if (!graceful) {
      child.kill();
      await exited;
      throw new Error('Packaged Electron did not exit after app.quit');
    }
  } finally {
    signal.abort();
  }
}

test.runIf(process.platform === 'win32' && !!executable)(
  'opens a captured legacy profile in the packaged app and keeps its native vault usable after rollback',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-packaged-upgrade-'));
    const dataDir = join(root, 'runtime');
    const userData = join(root, 'desktop');
    const backup = join(root, 'pre-update');
    let desktop: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    let controller: Awaited<ReturnType<typeof createDesktopController>> | undefined;
    try {
      const fixture = join(root, 'captured');
      await mkdir(fixture);
      const legacy = await loadSchema1(fixture);
      const oldStore = new legacy.Store(dataDir);
      const reference = new legacy.ArtifactStore(dataDir).put('Recorded legacy artifact');
      oldStore.putRecord('release-test', 'history', {
        text: 'Recorded legacy history',
        hash: reference.hash,
      });
      oldStore.close();

      desktop = await _electron.launch({
        executablePath: executable!,
        args: [],
        timeout: 20000,
        env: {
          ...process.env,
          HORAE_E2E: '1',
          HORAE_DATA_DIR: dataDir,
          HORAE_ELECTRON_USER_DATA: userData,
        },
      });
      const page = await desktop.firstWindow();
      await page.waitForURL('app://local/index.html');
      const info = await page.evaluate(async () => ({
        info: await window.horae.appInfo(),
        updates: await window.horae.desktopUpdate({ action: 'status' }),
      }));
      const { version } = JSON.parse(
        await readFile(new URL('../apps/desktop/package.json', import.meta.url), 'utf8'),
      );
      expect(version).toEqual(expect.any(String));
      expect(info.info.version).toBe(version);
      expect(info.updates).toMatchObject({ state: 'UNAVAILABLE', runningVersion: version });
      // Explorer reads the executable's resource, independently of app.asar.
      const { stdout } = await exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$file = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:HORAE_B6_PACKAGED_EXE); ' +
            '[Console]::WriteLine($file.ProductName); [Console]::WriteLine($file.FileVersion)',
        ],
        { windowsHide: true },
      );
      expect(stdout.trim().split(/\r?\n/)).toEqual(['Horae', version]);
      const resources = join(dirname(executable!), 'resources');
      controller = await createDesktopController({
        dataDir,
        backend: 'native',
        nodePath: join(resources, 'node', 'node.exe'),
        daemonPath: join(resources, 'dist', 'apps', 'daemon', 'src', 'main.js'),
      });
      const secret = randomBytes(16).toString('hex');
      await controller.saveApiConnection({
        id: 'offline-upgrade-fixture',
        label: 'Offline upgrade fixture',
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1',
        apiKey: secret,
      });
      const encrypted = (await readdir(join(dataDir, '.credentials'))).filter((name) =>
        name.endsWith('.dpapi'),
      );
      expect(encrypted).toHaveLength(1);
      const vault = new CredentialVault(dataDir);
      const credentialReference = encrypted[0]!.slice(0, -'.dpapi'.length);
      expect(await vault.get(credentialReference)).toBe(secret);
      await controller.backupForUpdate(backup);
      controller = undefined;
      await stopPackagedApp(desktop);
      desktop = undefined;
      expect(verifyBackup(backup).schemaVersion).toBeGreaterThan(1);
      const modified = openStore(dataDir);
      modified.putRecord('release-test', 'history', { text: 'Interrupted new profile' });
      modified.close();
      const recovery = await exec(
        join(resources, 'node', 'node.exe'),
        [
          join(resources, 'dist', 'apps', 'cli', 'src', 'main.js'),
          'recover-upgrade',
          backup,
          '--data-dir',
          dataDir,
        ],
        { windowsHide: true },
      );
      expect(JSON.parse(recovery.stdout)).toMatchObject({
        databasePath: join(dataDir, 'horae.db'),
      });
      const history = openStore(dataDir);
      try {
        expect(history.getRecord('release-test', 'history')).toEqual({
          text: 'Recorded legacy history',
          hash: reference.hash,
        });
      } finally {
        history.close();
      }
      const originals = new ArtifactStore(dataDir, { readOnly: true });
      try {
        expect(originals.read(reference.hash).toString('utf8')).toBe('Recorded legacy artifact');
      } finally {
        originals.close();
      }
      expect(await vault.get(credentialReference)).toBe(secret);
    } finally {
      if (desktop) await stopPackagedApp(desktop).catch(() => {});
      await controller?.shutdown().catch(() => {});
      await controller?.close().catch(() => {});
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  },
  72_000,
);
