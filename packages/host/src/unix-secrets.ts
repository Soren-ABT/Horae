import { spawn } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createSecretKey,
  randomBytes,
  scrypt,
  type KeyObject,
} from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const SERVICE = 'io.horae.profile-vault';
const MAGIC = Buffer.from('horae-vault:1\n');
const missing = (error: unknown) =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';

function ownedFile(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > limit)
      throw new Error('UNSAFE_VAULT_FILE');
    const bytes = readFileSync(fd);
    if (bytes.length > limit) {
      bytes.fill(0);
      throw new Error('UNSAFE_VAULT_FILE');
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function command(executable: string, args: string[], input?: string) {
  return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill(), 5000);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (bytes: Buffer) => {
      size += bytes.length;
      if (size > 4096) child.kill();
      else chunks.push(bytes);
    });
    child.once('error', () => reject(new Error('CREDENTIAL_PROTECTION_UNAVAILABLE')));
    child.once('close', (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks);
      try {
        if (size > 4096 || status === null) reject(new Error('CREDENTIAL_PROTECTION_UNAVAILABLE'));
        else resolve({ status, stdout: stdout.toString('utf8').trim() });
      } finally {
        stdout.fill(0);
        for (const chunk of chunks) chunk.fill(0);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function systemKey(scope: string, credentialsExist: boolean): Promise<Buffer> {
  const mac = process.platform === 'darwin';
  const executable = mac ? '/usr/bin/security' : '/usr/bin/secret-tool';
  const linuxAttributes = ['application', SERVICE, 'profile', scope];
  const lookup = mac
    ? ['find-generic-password', '-s', SERVICE, '-a', scope, '-w']
    : ['lookup', ...linuxAttributes];
  const prior = await command(executable, lookup);
  if (prior.status === 0 && /^[a-f0-9]{64}$/.test(prior.stdout))
    return Buffer.from(prior.stdout, 'hex');
  if (credentialsExist) throw new Error('CREDENTIAL_VAULT_LOCKED');
  const key = randomBytes(32);
  try {
    const text = key.toString('hex');
    // The macOS command interpreter consumes the password from stdin. It never enters argv.
    if (mac)
      await command(
        executable,
        ['-i'],
        `add-generic-password -s ${SERVICE} -a ${scope} -w ${text}\n`,
      );
    else {
      const saved = await command(
        executable,
        ['store', '--label=Horae profile vault', ...linuxAttributes],
        text,
      );
      if (saved.status !== 0) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    }
    const stored = await command(executable, lookup);
    if (stored.status !== 0 || !/^[a-f0-9]{64}$/.test(stored.stdout))
      throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    return Buffer.from(stored.stdout, 'hex');
  } finally {
    key.fill(0);
  }
}

async function fileKey(directory: string, unlockFile: string): Promise<Buffer> {
  const input = ownedFile(unlockFile, 4096);
  try {
    if (input.length < 16) throw new Error('VAULT_UNLOCK_FILE_TOO_SHORT');
    const saltFile = join(directory, 'passphrase-salt');
    let salt: Buffer;
    try {
      salt = ownedFile(saltFile, 32);
    } catch (error) {
      if (!missing(error)) throw error;
      if (readdirSync(directory).some((name) => name.endsWith('.enc')))
        throw new Error('CREDENTIAL_VAULT_LOCKED');
      salt = randomBytes(32);
      writeFileSync(saltFile, salt, { mode: 0o600, flag: 'wx' });
    }
    if (salt.length !== 32) throw new Error('INVALID_VAULT_SALT');
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(
        input,
        salt,
        32,
        { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
        (error, result) => (error ? reject(error) : resolve(result)),
      ),
    );
  } finally {
    input.fill(0);
  }
}

export function unixSecretProtector(dataDir: string) {
  let pending: Promise<KeyObject> | undefined;
  const unlockFile = process.platform === 'linux' ? process.env.HORAE_VAULT_UNLOCK_FILE : undefined;
  const root = realpathSync(dataDir);
  const scope = createHash('sha256').update(root).digest('hex');
  const context = Buffer.from('horae-profile:' + scope);
  const directory = join(root, '.credentials');

  async function load() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const entries = readdirSync(directory);
    if (!unlockFile && entries.includes('passphrase-salt'))
      throw new Error('CREDENTIAL_VAULT_LOCKED');
    const bytes = unlockFile
      ? await fileKey(directory, unlockFile)
      : await systemKey(
          scope,
          entries.some((name) => name.endsWith('.enc')),
        );
    try {
      return createSecretKey(bytes);
    } finally {
      bytes.fill(0);
    }
  }

  function key() {
    pending ??= load().catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  }

  return {
    async protectSecret(bytes: Uint8Array) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', await key(), iv);
      cipher.setAAD(context);
      const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
    },
    async unprotectSecret(bytes: Uint8Array) {
      const prefix = MAGIC.length;
      if (bytes.length < prefix + 28 || !MAGIC.equals(bytes.subarray(0, prefix)))
        throw new Error('INVALID_VAULT_CIPHERTEXT');
      const cipher = createDecipheriv(
        'aes-256-gcm',
        await key(),
        bytes.subarray(prefix, prefix + 12),
      );
      cipher.setAAD(context);
      cipher.setAuthTag(bytes.subarray(prefix + 12, prefix + 28));
      return Buffer.concat([cipher.update(bytes.subarray(prefix + 28)), cipher.final()]);
    },
  };
}
