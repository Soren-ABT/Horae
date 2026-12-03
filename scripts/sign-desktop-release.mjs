import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ReleaseChannelSchema,
  ReleasePlatformSchema,
  ReleaseVersionSchema,
} from '../dist/packages/contracts/src/desktop-update.js';
import {
  releaseFeedConfig,
  signReleaseManifest,
} from '../dist/packages/control/src/release-manifest.js';

const { values } = parseArgs({
  options: {
    asset: { type: 'string' },
    out: { type: 'string' },
    platform: { type: 'string' },
    version: { type: 'string' },
    channel: { type: 'string' },
  },
});
if (
  !values.asset ||
  !values.out ||
  !process.env.HORAE_RELEASE_FEED_FILE ||
  !process.env.HORAE_RELEASE_SIGNING_KEY_FILE
)
  throw new Error(
    'Provide --asset, --out, --platform, --version, --channel and the release feed and signing key files.',
  );

const platform = ReleasePlatformSchema.parse(values.platform);
const version = ReleaseVersionSchema.parse(values.version);
const channel = ReleaseChannelSchema.parse(values.channel);
const feed = releaseFeedConfig(
  JSON.parse(readFileSync(process.env.HORAE_RELEASE_FEED_FILE, 'utf8')),
);
const key = createPrivateKey(readFileSync(process.env.HORAE_RELEASE_SIGNING_KEY_FILE));
if (feed.channel !== channel || !createPublicKey(key).equals(feed.key))
  throw new Error('The channel and signing identity must match the packaged feed config.');

const assetPath = resolve(values.asset);
const filename = basename(assetPath);
const expected =
  platform === 'win32-x64'
    ? `Horae-Setup-${version}-x64.exe`
    : platform === 'linux-x64'
      ? `Horae-${version}-x64.AppImage`
      : `Horae-${version}-arm64.zip`;
if (filename !== expected) throw new Error(`Expected the packaged release asset ${expected}`);
const initial = statSync(assetPath);
if (!initial.isFile() || initial.size > 2 * 1024 ** 3) throw new Error('Invalid release asset');
const digest = createHash('sha512');
let bytes = 0;
for await (const chunk of createReadStream(assetPath)) {
  digest.update(chunk);
  bytes += chunk.length;
}
const completed = statSync(assetPath);
if (
  bytes !== initial.size ||
  initial.mtimeMs !== completed.mtimeMs ||
  initial.ino !== completed.ino
)
  throw new Error('Release asset changed during signing');
const signed = signReleaseManifest(
  {
    format: 1,
    channel,
    platform,
    version,
    asset: { filename, bytes, sha512: digest.digest('base64') },
  },
  key,
);
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const path = join(out, platform + '.json');
writeFileSync(path, JSON.stringify(signed, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(path + '\n');
