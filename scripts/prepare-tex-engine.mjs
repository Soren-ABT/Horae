import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const releases = {
  'win32-x64': [
    'x86_64-pc-windows-msvc.zip',
    'f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin.tar.gz',
    'a3f1cac7c5678f01661a92212f58480ae3b0634115d880dbc59e2953ded45667',
  ],
  'linux-x64': [
    'x86_64-unknown-linux-musl.tar.gz',
    '8533d07f9ccbd7a65824b9e0459041bca34af1eb33daba48f59215593753a3b7',
  ],
};
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Retry transient transport errors, but never accept or cache an unverified binary. */
export async function downloadArchive(url, expected, { request = fetch, wait = delay } = {}) {
  for (let attempt = 1; ; attempt++) {
    let response;
    let bytes;
    try {
      response = await request(url, { signal: AbortSignal.timeout(120_000) });
      if (response.ok) {
        bytes = Buffer.from(await response.arrayBuffer());
      } else {
        await response.body?.cancel();
        throw new Error('Tectonic download: HTTP ' + response.status);
      }
    } catch (error) {
      const retryable =
        response && !response.ok
          ? [408, 429, 500, 502, 503, 504].includes(response.status)
          : error instanceof TypeError || error?.name === 'TimeoutError';
      if (!retryable || attempt >= 3) throw error;
      const seconds = Number(response?.headers.get('retry-after'));
      const pause = seconds > 0 ? seconds * 1000 : 1000 * 2 ** (attempt - 1);
      if (pause > 60_000) throw error;
      console.warn('Tectonic download interrupted, retrying in ' + pause + ' ms');
      await wait(pause);
      continue;
    }
    if (digest(bytes) !== expected) throw new Error('Tectonic archive checksum mismatch');
    return bytes;
  }
}

export async function prepareTexEngine(destination) {
  const platform = process.platform + '-' + process.arch;
  const release = releases[platform];
  if (!release) throw new Error('Unsupported Tectonic release platform: ' + platform);
  const binary = process.platform === 'win32' ? 'tectonic.exe' : 'tectonic';
  const cache = resolve('.cache', 'tex-engine', '0.17.0', platform);
  mkdirSync(cache, { recursive: true });
  const archive = join(cache, release[0]);
  if (!existsSync(archive) || digest(readFileSync(archive)) !== release[1]) {
    const url =
      'https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-' +
      release[0];
    const bytes = await downloadArchive(url, release[1]);
    const tmp = join(cache, crypto.randomUUID() + '.tmp');
    writeFileSync(tmp, bytes);
    renameSync(tmp, archive);
  }
  const stage = mkdtempSync(join(cache, 'unpack-'));
  try {
    execFileSync('tar', ['-xf', archive, '-C', stage], { windowsHide: true });
    mkdirSync(destination, { recursive: true });
    copyFileSync(join(stage, binary), join(destination, binary));
    copyFileSync(
      new URL('./licenses/tectonic.txt', import.meta.url),
      join(destination, 'LICENSE.txt'),
    );
    chmodSync(join(destination, binary), 0o755);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await prepareTexEngine(resolve('apps/desktop/out/tex'));
