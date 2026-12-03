import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { ReleaseManifest } from '../packages/contracts/src/desktop-update.js';
import {
  DesktopRelease,
  type DesktopReleasePort,
} from '../packages/control/src/desktop-release.js';
import { replaceAppImage } from '../packages/control/src/release-asset.js';
import {
  releaseFeedConfig,
  signReleaseManifest,
  verifyReleaseManifest,
} from '../packages/control/src/release-manifest.js';
import { restoreUpgradeBackup, verifyBackup } from '../packages/storage/src/backup-restore.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { markUpgradeBackup } from '../packages/storage/src/upgrade-backup-origin.js';

const asset = (name: string, bytes: string) => ({
  filename: name,
  bytes: Buffer.byteLength(bytes),
  sha512: createHash('sha512').update(bytes).digest('base64'),
});

test('verifies platform and release channel with the packaged signing key', () => {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const feed = releaseFeedConfig({
    format: 1,
    origin: 'https://release.example.test/horae',
    channel: 'stable',
    publicKey,
  });
  expect(feed.origin).toBe('https://release.example.test/horae/');
  expect(() =>
    releaseFeedConfig({ ...feed, key: undefined, origin: 'http://release.example.test' }),
  ).toThrow();
  const stable = {
    format: 1,
    channel: 'stable',
    platform: 'win32-x64',
    version: '1.4.3',
    asset: asset('Horae-Setup-1.4.3-x64.exe', 'signed Windows installer fixture'),
  } as const;
  const preview = {
    ...stable,
    channel: 'preview',
    platform: 'darwin-arm64',
    version: '1.5.0-preview.1',
    asset: asset('Horae-1.5.0-preview.1-arm64.zip', 'signed macOS desktop zip fixture'),
  } as const;
  const linux = {
    ...stable,
    platform: 'linux-x64',
    asset: asset('Horae-1.4.3-x64.AppImage', 'Linux release image'),
  } as const;
  for (const manifest of [stable, preview, linux]) {
    const signed = signReleaseManifest(manifest, keys.privateKey);
    expect(verifyReleaseManifest(signed, feed.key, manifest.channel, manifest.platform)).toEqual(
      manifest,
    );
    expect(() =>
      verifyReleaseManifest(
        { ...signed, manifest: { ...manifest, asset: { ...manifest.asset, bytes: 555 } } },
        feed.key,
        manifest.channel,
        manifest.platform,
      ),
    ).toThrow('RELEASE_SIGNATURE_INVALID');
    const otherChannel = manifest.channel === 'stable' ? 'preview' : 'stable';
    expect(() => verifyReleaseManifest(signed, feed.key, otherChannel, manifest.platform)).toThrow(
      'RELEASE_SIGNATURE_INVALID',
    );
    const otherKey = generateKeyPairSync('ed25519').publicKey;
    expect(() =>
      verifyReleaseManifest(signed, otherKey, manifest.channel, manifest.platform),
    ).toThrow('RELEASE_SIGNATURE_INVALID');
  }
  expect(() =>
    signReleaseManifest({ ...stable, version: '1.5.0-preview.1' }, keys.privateKey),
  ).toThrow();
});

test('cancels downloads, revalidates the channel and resumes an interrupted install from a durable receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-release-state-'));
  const actions: string[] = [];
  const version = '1.2.0-preview.1';
  const candidate: Pick<ReleaseManifest, 'version' | 'asset'> = {
    version,
    asset: asset(`Horae-${version}-x64.AppImage`, 'replacement'),
  };
  let changed = true;
  let blockDownload = true;
  const port: DesktopReleasePort = {
    async check(channel) {
      actions.push(channel);
      return channel === 'preview' ? candidate : null;
    },
    async latest() {
      return changed ? { ...candidate, version: '1.2.0-preview.2' } : candidate;
    },
    async download(signal, progress) {
      progress(40);
      if (blockDownload)
        await new Promise<void>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
    },
    async backupAndStop(destination) {
      actions.push('backup');
      await mkdir(destination);
      await writeFile(join(destination, 'fixture-backup'), 'saved');
    },
    async install() {
      actions.push('install');
    },
  };
  try {
    const manager = new DesktopRelease(directory, '1.1.0', 'stable', port);
    expect((await manager.dispatch({ action: 'check' })).state).toBe('IDLE');
    expect((await manager.dispatch({ action: 'channel', channel: 'preview' })).channel).toBe(
      'preview',
    );
    expect((await manager.dispatch({ action: 'check' })).state).toBe('AVAILABLE');
    const download = manager.dispatch({ action: 'download' });
    expect(manager.status()).toMatchObject({ state: 'DOWNLOADING', percent: 40 });
    await manager.dispatch({ action: 'cancel' });
    expect((await download).state).toBe('AVAILABLE');
    blockDownload = false;
    expect((await manager.dispatch({ action: 'download' })).state).toBe('DOWNLOADED');
    expect(await manager.dispatch({ action: 'install' })).toMatchObject({
      state: 'IDLE',
      failure: 'UPDATE_SUPERSEDED',
    });
    expect(actions).toEqual(['stable', 'preview']);
    changed = false;
    await manager.dispatch({ action: 'check' });
    await manager.dispatch({ action: 'download' });
    expect((await manager.dispatch({ action: 'install' })).state).toBe('INSTALLING');
    expect(actions.slice(-2)).toEqual(['backup', 'install']);
    const oldAfterCrash = new DesktopRelease(directory, '1.1.0', 'stable', port);
    oldAfterCrash.confirmStartup();
    expect(oldAfterCrash.status()).toMatchObject({
      state: 'INTERRUPTED',
      channel: 'preview',
      version,
    });
    const updated = new DesktopRelease(directory, version, 'stable', port);
    expect(updated.status().state).toBe('INTERRUPTED');
    updated.confirmStartup();
    expect(updated.status().state).toBe('IDLE');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('replaces an AppImage only after verifying its bytes and retains the original executable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'horae-appimage-update-'));
  try {
    const original = join(dir, 'Horae.AppImage');
    const next = join(dir, 'incoming.AppImage');
    await writeFile(original, 'previous package', { mode: 0o755 });
    await writeFile(next, 'new package');
    await expect(
      replaceAppImage(original, next, asset('incoming.AppImage', 'two packages')),
    ).rejects.toThrow('RELEASE_DOWNLOAD_CHANGED');
    expect(await readFile(original, 'utf8')).toBe('previous package');
    const previous = await replaceAppImage(
      original,
      next,
      asset('incoming.AppImage', 'new package'),
    );
    expect(await readFile(previous, 'utf8')).toBe('previous package');
    expect(await readFile(original, 'utf8')).toBe('new package');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('restores a verified pre-update database and original artifacts while preserving the same vault', async () => {
  const base = await mkdtemp(join(tmpdir(), 'horae-upgrade-rollback-'));
  const profile = join(base, 'runtime');
  const backup = join(base, 'update-backup');
  const vault = join(profile, '.credentials');
  const cipherBytes = randomBytes(64);
  let db: ReturnType<typeof openStore> | undefined;
  try {
    db = openStore(profile);
    const originals = new ArtifactStore(profile);
    const original = originals.put('previous task evidence');
    originals.close();
    await mkdir(vault);
    const credential = join(vault, 'fixture.enc');
    await writeFile(credential, cipherBytes, { mode: 0o600 });
    db.putRecord('release-fixture', 'saved', { history: 'prior task', artifact: original.hash });
    await db.backup(backup);
    markUpgradeBackup(backup, profile);
    expect(verifyBackup(backup).artifacts).toEqual([original]);
    db.putRecord('release-fixture', 'saved', { history: 'unhealthy migration' });
    await expect(restoreUpgradeBackup(backup, profile)).rejects.toThrow('DATA_PRODUCER_BUSY');
    db.close();
    db = undefined;
    await rm(join(profile, 'artifacts', original.hash));
    const restored = await restoreUpgradeBackup(backup, profile);
    expect((await stat(restored.displaced)).isFile()).toBe(true);
    db = openStore(profile);
    expect(db.getRecord('release-fixture', 'saved')).toEqual({
      history: 'prior task',
      artifact: original.hash,
    });
    const evidence = new ArtifactStore(profile, { readOnly: true });
    try {
      expect(evidence.read(original.hash).toString('utf8')).toBe('previous task evidence');
    } finally {
      evidence.close();
    }
    expect(await readFile(credential)).toEqual(cipherBytes);
  } finally {
    db?.close();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
});
