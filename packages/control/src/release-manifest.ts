import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ReleaseFeedSchema,
  ReleaseManifestSchema,
  type ReleaseChannel,
  type ReleaseManifest,
  type ReleasePlatform,
} from '../../contracts/src/desktop-update.js';

const envelope = z.strictObject({
  manifest: ReleaseManifestSchema,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
});

function signingBytes(manifest: ReleaseManifest): Buffer {
  return Buffer.from(`horae-desktop-release-v1\n${canonicalJson(manifest)}`, 'utf8');
}

export function signReleaseManifest(input: unknown, key: KeyObject) {
  const manifest = ReleaseManifestSchema.parse(input);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
    throw new Error('RELEASE_KEY_INVALID');
  return { manifest, signature: sign(null, signingBytes(manifest), key).toString('base64') };
}

export function releasePublicKey(encoded: string) {
  const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('RELEASE_KEY_INVALID');
  return key;
}

export function verifyReleaseManifest(
  input: unknown,
  key: KeyObject,
  channel: ReleaseChannel,
  platform: ReleasePlatform,
) {
  const { manifest, signature } = envelope.parse(input);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    manifest.channel !== channel ||
    manifest.platform !== platform ||
    !verify(null, signingBytes(manifest), key, Buffer.from(signature, 'base64'))
  )
    throw new Error('RELEASE_SIGNATURE_INVALID');
  return manifest;
}

export function releaseFeedConfig(raw: unknown) {
  const parsed = ReleaseFeedSchema.parse(raw);
  const url = new URL(parsed.origin);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search)
    throw new Error('RELEASE_FEED_REQUIRES_HTTPS');
  const key = releasePublicKey(parsed.publicKey);
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/';
  return { ...parsed, origin: url.href, key };
}
