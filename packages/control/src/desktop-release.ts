import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ReleaseChannelSchema,
  ReleaseVersionSchema,
  type DesktopUpdateCommand,
  type DesktopUpdateStatus,
  type ReleaseChannel,
  type ReleaseManifest,
} from '../../contracts/src/desktop-update.js';
import { durableJson, ensureDirectory, syncDirectory } from '../../storage/src/files.js';

type Candidate = Pick<ReleaseManifest, 'version' | 'asset'>;

export interface DesktopReleasePort {
  check(channel: ReleaseChannel): Promise<Candidate | null>;
  download(signal: AbortSignal, progress: (percent: number) => void): Promise<void>;
  latest(channel: ReleaseChannel): Promise<Candidate>;
  backupAndStop(directory: string): Promise<void>;
  install(asset: ReleaseManifest['asset']): Promise<void>;
}

const journalSchema = z.strictObject({
  channel: ReleaseChannelSchema,
  attempt: z
    .strictObject({
      id: z.string().uuid(),
      from: ReleaseVersionSchema,
      to: ReleaseVersionSchema,
      phase: z.enum(['PREPARING', 'INSTALLING', 'VERIFIED']),
    })
    .optional(),
});
type Journal = z.infer<typeof journalSchema>;

function readJournal(path: string, channel: ReleaseChannel): Journal {
  try {
    return journalSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { channel };
    throw error;
  }
}

/** The installed application owns both update selection and the pre-migration backup. */
export class DesktopRelease {
  private journal: Journal;
  private state: DesktopUpdateStatus['state'];
  private candidate: Candidate | null = null;
  private percent: number | null = null;
  private failure: string | null = null;
  private downloadAbort: AbortController | undefined;
  private readonly file: string;

  constructor(
    private readonly directory: string,
    private readonly runningVersion: string,
    channel: ReleaseChannel,
    private readonly port?: DesktopReleasePort,
  ) {
    this.file = join(directory, 'update.json');
    this.journal = port ? readJournal(this.file, channel) : { channel };
    const pending = this.journal.attempt;
    this.state = !port
      ? 'UNAVAILABLE'
      : pending && pending.phase !== 'VERIFIED'
        ? 'INTERRUPTED'
        : 'IDLE';
  }

  /** Called only after the updated runtime has opened its profile and the window can load. */
  confirmStartup(): void {
    const pending = this.journal.attempt;
    if (pending?.phase === 'INSTALLING' && this.runningVersion === pending.to) {
      this.save({ ...this.journal, attempt: { ...pending, phase: 'VERIFIED' } });
      this.state = 'IDLE';
    }
  }

  status(): DesktopUpdateStatus {
    return {
      state: this.state,
      channel: this.journal.channel,
      runningVersion: this.runningVersion,
      version:
        this.candidate?.version ??
        (this.state === 'INTERRUPTED' ? (this.journal.attempt?.to ?? null) : null),
      percent: this.percent,
      failure: this.failure,
    };
  }

  private save(journal: Journal) {
    ensureDirectory(this.directory);
    const temporary = join(this.directory, `.update-${randomUUID()}`);
    try {
      durableJson(temporary, journal);
      renameSync(temporary, this.file);
      syncDirectory(this.directory);
      this.journal = journal;
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        /* A failed or moved temporary file is disposable. */
      }
      throw error;
    }
  }

  async dispatch(command: DesktopUpdateCommand): Promise<DesktopUpdateStatus> {
    if (command.action === 'status' || !this.port) return this.status();
    if (command.action === 'cancel') {
      this.downloadAbort?.abort();
      return this.status();
    }
    if (['CHECKING', 'DOWNLOADING', 'PREPARING', 'INSTALLING'].includes(this.state))
      return this.status();
    const port = this.port;
    this.failure = null;
    if (command.action === 'channel') {
      if (command.channel !== this.journal.channel) {
        this.save({ ...this.journal, channel: command.channel });
        this.candidate = null;
        this.percent = null;
        this.state = 'IDLE';
      }
    } else if (command.action === 'check') {
      this.state = 'CHECKING';
      this.candidate = null;
      this.percent = null;
      try {
        this.candidate = await port.check(this.journal.channel);
        this.state = this.candidate ? 'AVAILABLE' : 'IDLE';
      } catch {
        this.state = 'FAILED';
        this.failure = 'UPDATE_CHECK_FAILED';
      }
    } else if (command.action === 'download' && this.state === 'AVAILABLE') {
      this.state = 'DOWNLOADING';
      this.percent = 0;
      const active = new AbortController();
      this.downloadAbort = active;
      try {
        await port.download(active.signal, (value) => {
          if (!active.signal.aborted && Number.isFinite(value))
            this.percent = Math.max(0, Math.min(100, value));
        });
        active.signal.throwIfAborted();
        this.state = 'DOWNLOADED';
        this.percent = 100;
      } catch {
        this.state = 'AVAILABLE';
        if (!active.signal.aborted) this.failure = 'UPDATE_DOWNLOAD_FAILED';
        this.percent = null;
      } finally {
        this.downloadAbort = undefined;
      }
    } else if (command.action === 'install' && this.state === 'DOWNLOADED' && this.candidate) {
      this.state = 'PREPARING';
      try {
        const current = await port.latest(this.journal.channel);
        if (
          current.version !== this.candidate.version ||
          current.asset.sha512 !== this.candidate.asset.sha512
        ) {
          this.state = 'IDLE';
          this.failure = 'UPDATE_SUPERSEDED';
          this.candidate = null;
          this.percent = null;
          return this.status();
        }
        const attempt = {
          id: randomUUID(),
          from: this.runningVersion,
          to: current.version,
          phase: 'PREPARING',
        } as const;
        this.save({ ...this.journal, attempt });
        await port.backupAndStop(join(this.directory, attempt.id));
        this.save({ ...this.journal, attempt: { ...attempt, phase: 'INSTALLING' } });
        this.state = 'INSTALLING';
        await port.install(current.asset);
      } catch {
        this.state = 'FAILED';
        this.failure = 'UPDATE_INSTALL_PREPARATION_FAILED';
      }
    }
    return this.status();
  }
}
