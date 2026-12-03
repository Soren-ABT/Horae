import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { durableJson, ensureDirectory, rejectLinkedFile, syncDirectory } from './files.js';

const context = `${process.pid}-${threadId}-${randomUUID()}`;
const pins = new Map<string, { references: number; file: string }>();
const exclusive = new Set<string>();
export const GC_JOURNAL = 'artifact-gc-journal.json';
const lockName = '.horae-maintenance';
const pinName = '.horae-writers';
/** Pending file effects cannot be omitted from a backup or destroyed by maintenance. */
export function assertWorkspacePublicationsSettled(dataDir: string): void {
  const directory = join(dataDir, 'workspace-publications');
  if (!existsSync(directory)) return;
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || readdirSync(directory).length)
    throw new Error('WORKSPACE_PUBLICATION_RECOVERY_REQUIRED');
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
function guardEntry(dataDir: string): void {
  if (exclusive.has(dataDir)) return;
  if (existsSync(join(dataDir, lockName))) throw new Error('OFFLINE_MAINTENANCE_IN_PROGRESS');
  if (existsSync(join(dataDir, GC_JOURNAL))) throw new Error('ARTIFACT_GC_RECOVERY_REQUIRED');
}
/** Pin the producer's entire lifetime, including the gap between put and actor reference publication. */
export function registerDataProducer(directory: string): () => void {
  const dataDir = ensureDirectory(directory);
  guardEntry(dataDir);
  let pin = pins.get(dataDir);
  if (!pin) {
    const folder = ensureDirectory(join(dataDir, pinName));
    const file = join(folder, context + '.json');
    durableJson(file, { version: 1, pid: process.pid, threadId, context });
    pin = { references: 0, file };
    pins.set(dataDir, pin);
  }
  pin.references++;
  try {
    guardEntry(dataDir);
  } catch (error) {
    release(dataDir);
    throw error;
  }
  let closed = false;
  return () => {
    if (!closed) {
      closed = true;
      release(dataDir);
    }
  };
}
function release(dataDir: string): void {
  const pin = pins.get(dataDir);
  if (!pin || --pin.references > 0) return;
  try {
    unlinkSync(pin.file);
  } finally {
    pins.delete(dataDir);
  }
}
process.once('exit', () => {
  for (const pin of pins.values()) {
    try {
      unlinkSync(pin.file);
    } catch {
      /* dead pins are diagnosed by next maintenance */
    }
  }
});
/** Business mutation is forbidden even in the maintenance owner's event loop. */
export function assertDataPublicationAllowed(directory: string): void {
  if (existsSync(join(directory, lockName))) throw new Error('OFFLINE_MAINTENANCE_IN_PROGRESS');
  if (existsSync(join(directory, GC_JOURNAL))) throw new Error('ARTIFACT_GC_RECOVERY_REQUIRED');
}
export function isOfflineMaintenanceOwner(directory: string): boolean {
  return exclusive.has(directory);
}

function unlinkIfPresent(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readWriterPin(folder: string, name: string, errorCode: string) {
  const parts = /^([1-9]\d*)-(0|[1-9]\d*)-([a-f0-9-]+)\.json$/.exec(name);
  if (!parts) throw new Error(errorCode);
  const pid = Number(parts[1]),
    worker = Number(parts[2]),
    identity = name.slice(0, -5);
  if (!Number.isSafeInteger(pid) || pid > 0x7fff_ffff || !Number.isSafeInteger(worker))
    throw new Error(errorCode);
  const file = join(folder, name);
  let raw: string;
  try {
    rejectLinkedFile(file);
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let pin;
  try {
    pin = JSON.parse(raw);
  } catch {
    // An abrupt exit can interrupt the first write. Only an actual generated pin name can
    // identify an incomplete registration. Its process or observed worker exit still fences GC.
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(parts[3]!))
      throw new Error(errorCode);
    return { file, pid, identity, complete: false };
  }
  if (pin?.version !== 1 || pin.pid !== pid || pin.threadId !== worker || pin.context !== identity)
    throw new Error(errorCode);
  return { file, pid, identity, complete: true };
}

/** Only a parent that observed this Worker exit may retire its pins while the PID remains alive. */
export function reapExitedThreadProducerPins(directory: string, exitedThreadId: number): void {
  if (!Number.isSafeInteger(exitedThreadId) || exitedThreadId <= 0 || exitedThreadId === threadId)
    throw new Error('INVALID_EXITED_WORKER_ID');
  if (!existsSync(directory)) return;
  const dataDir = ensureDirectory(directory),
    folder = join(dataDir, pinName);
  if (!existsSync(folder)) return;
  ensureDirectory(folder);
  const pattern = new RegExp(`^${process.pid}-${exitedThreadId}-[a-f0-9-]+\\.json$`);
  for (const name of readdirSync(folder)) {
    if (!pattern.test(name)) continue;
    const pin = readWriterPin(folder, name, 'UNREADABLE_EXITED_PRODUCER_PIN');
    if (pin) unlinkIfPresent(pin.file);
  }
  syncDirectory(folder);
}
function foreignProducers(dataDir: string): string[] {
  const folder = join(dataDir, pinName);
  if (!existsSync(folder)) return [];
  ensureDirectory(folder);
  const active: string[] = [];
  for (const name of readdirSync(folder)) {
    const pin = readWriterPin(folder, name, 'UNREADABLE_PRODUCER_PIN');
    if (!pin || (pin.complete && pin.identity === context)) continue;
    if (alive(pin.pid)) active.push(pin.identity);
    else unlinkIfPresent(pin.file);
  }
  return active;
}
function clearDeadLock(dataDir: string, lock: string): void {
  const stat = lstatSync(lock);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_MAINTENANCE_LOCK');
  const names = readdirSync(lock);
  if (names.some((name) => name !== 'owner.json')) throw new Error('UNREADABLE_MAINTENANCE_LOCK');
  if (names.length) {
    const file = join(lock, 'owner.json');
    rejectLinkedFile(file);
    try {
      const owner = JSON.parse(readFileSync(file, 'utf8'));
      if (
        owner?.version !== 1 ||
        !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 ||
        owner.pid > 0x7fff_ffff
      )
        throw new Error('UNREADABLE_MAINTENANCE_LOCK');
      if (alive(owner.pid)) throw new Error('OFFLINE_MAINTENANCE_IN_PROGRESS');
    } catch (error) {
      // The maintenance process registers its writer pin before creating this lock.
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error;
    }
  }
  if (foreignProducers(dataDir).length) throw new Error('DATA_PRODUCER_BUSY');
  unlinkIfPresent(join(lock, 'owner.json'));
  rmdirSync(lock);
}
/** Explicit offline entry. New producers cannot cross the lock/pin handshake; crashed journals stay fenced. */
export async function withOfflineMaintenance<T>(
  directory: string,
  run: () => T | Promise<T>,
): Promise<T> {
  const dataDir = ensureDirectory(directory),
    lock = join(dataDir, lockName);
  assertWorkspacePublicationsSettled(dataDir);
  if (exclusive.has(dataDir)) throw new Error('NESTED_MAINTENANCE_FORBIDDEN');
  // The current event loop may also have an awaited put→reference publication.
  // Its existing producers must close before we register the maintenance pin.
  if (pins.has(dataDir)) throw new Error('DATA_PRODUCER_BUSY');
  // Register before inspecting a stale lock. A second recovering process must see us before
  // it can retire that lock, including between the empty-directory and owner-file publications.
  const releasePin = registerDataProducerForRecovery(dataDir);
  let locked = false;
  try {
    if (existsSync(lock)) {
      try {
        clearDeadLock(dataDir, lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    try {
      mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error('OFFLINE_MAINTENANCE_IN_PROGRESS');
      throw error;
    }
    locked = true;
    durableJson(join(lock, 'owner.json'), { version: 1, pid: process.pid, threadId, context });
    if (foreignProducers(dataDir).length) throw new Error('DATA_PRODUCER_BUSY');
    exclusive.add(dataDir);
    return await run();
  } finally {
    exclusive.delete(dataDir);
    try {
      if (locked) {
        if (existsSync(join(lock, 'owner.json'))) unlinkSync(join(lock, 'owner.json'));
        rmdirSync(lock);
        syncDirectory(dataDir);
      }
    } finally {
      releasePin();
    }
  }
}
function registerDataProducerForRecovery(dataDir: string): () => void {
  // A journal deliberately blocks ordinary open; only this offline owner can inspect and recover it.
  exclusive.add(dataDir);
  try {
    return registerDataProducer(dataDir);
  } finally {
    exclusive.delete(dataDir);
  }
}
