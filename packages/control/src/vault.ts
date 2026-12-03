import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { unixSecretProtector } from '../../host/src/unix-secrets.js';

export interface SecretProtector {
  protectSecret(bytes: Uint8Array): Promise<Uint8Array>;
  unprotectSecret(bytes: Uint8Array): Promise<Uint8Array>;
}

/** Daemon-owned vault. Only ciphertext is stored; renderer receives no read-secret method. */
export class CredentialVault {
  private unixProtector?: SecretProtector;
  constructor(
    private readonly dataDir: string,
    private readonly protector?: SecretProtector,
  ) {}

  private async host(): Promise<SecretProtector> {
    if (this.protector) return this.protector;
    if (process.platform === 'linux' || process.platform === 'darwin')
      return (this.unixProtector ??= unixSecretProtector(this.dataDir));
    return import('../../host/src/index.js');
  }

  private extension() {
    return process.platform === 'win32' ? '.dpapi' : '.enc';
  }

  async available(): Promise<boolean> {
    try {
      const host = await this.host();
      const probe = Buffer.from('Horae credential boundary probe');
      const result = await host.unprotectSecret(await host.protectSecret(probe));
      return probe.equals(Buffer.from(result));
    } catch {
      return false;
    }
  }

  async put(secret: string): Promise<string> {
    if (!secret || secret.length > 16384) throw new Error('INVALID_CREDENTIAL');
    const host = await this.host();
    const plaintext = Buffer.from(secret, 'utf8');
    let encrypted: Uint8Array;
    try {
      encrypted = await host.protectSecret(plaintext);
    } finally {
      plaintext.fill(0);
    }
    const reference = randomUUID();
    const directory = join(this.dataDir, '.credentials');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const fd = openSync(join(directory, reference + this.extension()), 'wx', 0o600);
    try {
      writeFileSync(fd, encrypted);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return reference;
  }

  async get(reference: string): Promise<string> {
    if (!/^[a-f0-9-]{36}$/.test(reference)) throw new Error('INVALID_CREDENTIAL_REFERENCE');
    const path = join(this.dataDir, '.credentials', reference + this.extension());
    if (!existsSync(path)) throw new Error('CREDENTIAL_UNAVAILABLE');
    const host = await this.host();
    const plaintext = Buffer.from(await host.unprotectSecret(readFileSync(path)));
    try {
      return plaintext.toString('utf8');
    } finally {
      plaintext.fill(0);
    }
  }

  remove(reference: string): void {
    if (!/^[a-f0-9-]{36}$/.test(reference)) throw new Error('INVALID_CREDENTIAL_REFERENCE');
    try {
      unlinkSync(join(this.dataDir, '.credentials', reference + this.extension()));
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
        throw error;
    }
  }
}
