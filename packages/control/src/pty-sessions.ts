import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { IPty } from 'node-pty';
import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { PtyCommandSchema, PtyViewSchema, type PtyCommand } from '../../contracts/src/pty.js';
import type {
  TerminalGrant,
  TerminalOutput,
  TerminalRef,
  TerminalSize,
  TerminalView,
} from '../../contracts/src/session-api.js';
import { launchPty } from '../../host/src/pty.js';
import { PtyOutput } from './pty-output.js';

type Start = Extract<PtyCommand, { action: 'open' }>;
type Session = { version: number; root: string; device: bigint; inode: bigint };
type InputOwner = { lease: string; lastSequence: number; lastDigest?: string };
interface ActiveTerminal {
  view: TerminalView;
  recordedInput: string;
  scope: Session;
  process: IPty;
  output: PtyOutput;
  closed: Promise<void>;
  owner: InputOwner | null;
}
const MAX_ACTIVE = 8;
const MAX_RETAINED = 40;
const metadata = z.strictObject({
  version: z.literal(1),
  recordedInput: z.string().regex(/^[a-f0-9]{64}$/),
  view: PtyViewSchema,
});
type Stored = z.infer<typeof metadata>;

function active(state: TerminalView['state']): boolean {
  return state === 'STARTING' || state === 'RUNNING' || state === 'STOPPING';
}
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const launchId = (input: Start) => 'pty-' + digest([input.sessionId, input.requestId]).slice(0, 32);
const missing = (error: unknown) =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
const failure = (code: string, message: string) => new HoraeError(code, message);

/** The authenticated profile daemon owns PTYs independently of consuming clients. */
export class PtySessions {
  private readonly directory: string;
  private readonly terminals = new Map<string, ActiveTerminal>();
  private readonly pending = new Map<string, { hash: string; ready: Promise<TerminalView> }>();
  private refreshing = false;
  private refreshAgain = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    dataDir: string,
    private readonly readGrant: (sessionId: string) => Promise<TerminalGrant | null>,
    private readonly spawnTerminal: (root: string, size: TerminalSize) => Promise<IPty> = launchPty,
  ) {
    this.directory = join(dataDir, 'pty-sessions');
  }

  async command(raw: unknown): Promise<unknown> {
    const input = PtyCommandSchema.parse(raw);
    switch (input.action) {
      case 'grant':
        return this.readGrant(input.sessionId);
      case 'open':
        return this.start(input);
      case 'read':
        return this.page(input, input.after);
      case 'attach': {
        const terminal = this.running(input);
        await this.recheck(terminal);
        if (input.expectedOwnerRevision !== terminal.view.ownerRevision)
          throw failure('PTY_OWNER_CONFLICT', 'The terminal input attachment changed.');
        terminal.view.ownerRevision++;
        terminal.owner = { lease: randomUUID(), lastSequence: 0 };
        return { ownerRevision: terminal.view.ownerRevision, lease: terminal.owner.lease };
      }
      case 'write':
      case 'resize':
      case 'close': {
        const terminal = this.running(input);
        await this.recheck(terminal);
        const owner = terminal.owner;
        if (
          !owner ||
          owner.lease !== input.lease ||
          input.ownerRevision !== terminal.view.ownerRevision
        )
          throw failure(
            'PTY_INPUT_NOT_OWNED',
            'Attach as the input owner before controlling this terminal.',
          );
        if (input.action === 'write') this.write(terminal, owner, input);
        else if (input.action === 'resize') {
          terminal.process.resize(input.columns, input.rows);
          terminal.view.columns = input.columns;
          terminal.view.rows = input.rows;
        } else this.stop(terminal, 'user');
        return { ...terminal.view };
      }
    }
  }

  private async scope(sessionId: string): Promise<Session> {
    const grant = await this.readGrant(sessionId);
    if (!grant) throw failure('PTY_GRANT_REQUIRED', 'Authorize a host directory for this task.');
    const root = await realpath(grant.root);
    const identity = await stat(root, { bigint: true });
    if (!identity.isDirectory())
      throw failure('PTY_GRANT_CHANGED', 'The approved directory changed.');
    return { version: grant.version, root, device: identity.dev, inode: identity.ino };
  }

  private async recheck(terminal: ActiveTerminal) {
    const current = await this.scope(terminal.view.sessionId).catch(() => null);
    const scope = terminal.scope;
    if (
      !current ||
      current.version !== scope.version ||
      current.root !== scope.root ||
      current.device !== scope.device ||
      current.inode !== scope.inode
    ) {
      this.stop(terminal, 'grant-changed');
      throw failure('PTY_GRANT_CHANGED', 'The PTY directory grant changed.');
    }
    if (terminal.view.state !== 'RUNNING' || this.closing)
      throw failure('PTY_NOT_RUNNING', 'The terminal process is no longer accepting input.');
  }

  private statePath(id: string) {
    return join(this.directory, id + '.json');
  }

  private saved(id: string): Stored | undefined {
    try {
      return metadata.parse(JSON.parse(readFileSync(this.statePath(id), 'utf8')));
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  private persist(view: TerminalView, recordedInput: string) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const path = this.statePath(view.terminalId);
    const temporary = path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, view, recordedInput }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private previous(ref: TerminalRef): TerminalView | null {
    const stored = this.saved(ref.terminalId)?.view;
    if (!stored || stored.sessionId !== ref.sessionId || stored.terminalId !== ref.terminalId)
      return null;
    return active(stored.state)
      ? { ...stored, state: 'LOST', processId: null, reason: 'owner-lost', ownerRevision: 0 }
      : stored;
  }

  private start(input: Start): Promise<TerminalView> {
    const terminalId = launchId(input);
    const hash = digest(input);
    const pending = this.pending.get(terminalId);
    if (pending) {
      if (pending.hash !== hash)
        throw failure('PTY_LAUNCH_CONFLICT', 'The launch identity is already in use.');
      return pending.ready;
    }
    const saved = this.saved(terminalId);
    if (saved) {
      if (saved.recordedInput !== hash)
        throw failure('PTY_LAUNCH_CONFLICT', 'The launch identity is already in use.');
      const live = this.terminals.get(terminalId);
      return Promise.resolve(live ? { ...live.view } : this.previous({ ...input, terminalId })!);
    }
    if (
      this.closing ||
      this.pending.size +
        [...this.terminals.values()].filter((terminal) => active(terminal.view.state)).length >=
        MAX_ACTIVE
    )
      throw failure('PTY_LIMIT', 'The profile is stopping or already has eight active terminals.');
    const ready = this.open(input, terminalId, hash).finally(() => this.pending.delete(terminalId));
    this.pending.set(terminalId, { hash, ready });
    return ready;
  }

  private async open(input: Start, terminalId: string, hash: string): Promise<TerminalView> {
    const scope = await this.scope(input.sessionId);
    if (scope.version !== input.grantVersion || this.closing)
      throw failure('PTY_GRANT_CHANGED', 'Use the current terminal directory grant.');
    const view: TerminalView = {
      terminalId,
      sessionId: input.sessionId,
      columns: input.columns,
      rows: input.rows,
      state: 'STARTING',
      backend: process.platform === 'win32' ? 'conpty' : 'unix',
      processId: null,
      exitCode: null,
      signal: null,
      reason: null,
      ownerRevision: 0,
      outputEnd: 0,
    };
    this.persist(view, hash);
    let child: IPty;
    try {
      child = await this.spawnTerminal(scope.root, input);
    } catch (error) {
      view.state = 'FAILED';
      view.reason = 'launch-failed';
      this.persist(view, hash);
      throw error;
    }
    const output = new PtyOutput();
    let acknowledgeExit!: () => void;
    const closed = new Promise<void>((resolveExit) => {
      acknowledgeExit = resolveExit;
    });
    const terminal: ActiveTerminal = {
      view,
      recordedInput: hash,
      scope,
      process: child,
      output,
      closed,
      owner: null,
    };
    view.state = 'RUNNING';
    view.processId = child.pid;
    const data = child.onData((bytes) => {
      output.append(bytes);
      view.outputEnd = output.end;
    });
    const exit = child.onExit(({ exitCode, signal }) => {
      view.state = 'EXITED';
      view.exitCode = Number.isInteger(exitCode) ? exitCode : null;
      view.signal = signal ?? null;
      terminal.owner = null;
      data.dispose();
      exit.dispose();
      try {
        this.persist(view, hash);
      } catch {
        // The live view has the observed exit; a replacement owner reports LOST if no receipt survived.
      } finally {
        acknowledgeExit();
      }
    });
    this.terminals.set(terminalId, terminal);
    try {
      this.persist(view, hash);
      await this.recheck(terminal);
    } catch (error) {
      this.stop(terminal, this.closing ? 'daemon-shutdown' : 'grant-changed');
      throw error;
    }
    this.evictClosed();
    return { ...view };
  }

  private running(ref: TerminalRef) {
    const terminal = this.terminals.get(ref.terminalId);
    if (terminal?.view.sessionId !== ref.sessionId || terminal.view.state !== 'RUNNING')
      throw failure('PTY_NOT_RUNNING', 'The terminal process is unavailable.');
    return terminal;
  }

  private page(ref: TerminalRef, after: number): TerminalOutput {
    const terminal = this.terminals.get(ref.terminalId);
    if (terminal?.view.sessionId === ref.sessionId)
      return { terminal: { ...terminal.view }, ...terminal.output.page(after) };
    const view = this.previous(ref);
    if (!view) throw failure('PTY_NOT_FOUND', 'The terminal is unavailable in this session.');
    return {
      terminal: view,
      from: view.outputEnd,
      to: view.outputEnd,
      truncated: view.state === 'LOST' || after !== view.outputEnd,
      dataBase64: '',
    };
  }

  private write(
    terminal: ActiveTerminal,
    owner: InputOwner,
    input: Extract<PtyCommand, { action: 'write' }>,
  ) {
    const hash = digest(input.text);
    if (input.sequence === owner.lastSequence && hash === owner.lastDigest) return;
    if (input.sequence !== owner.lastSequence + 1)
      throw failure('PTY_INPUT_SEQUENCE', 'The terminal input sequence is stale or out of order.');
    owner.lastSequence = input.sequence;
    owner.lastDigest = hash;
    try {
      terminal.process.write(input.text);
    } catch {
      this.stop(terminal, 'user');
      throw failure(
        'PTY_INPUT_UNKNOWN',
        'The input could not be confirmed. The terminal is closing.',
      );
    }
  }

  private stop(terminal: ActiveTerminal, reason: TerminalView['reason']) {
    if (terminal.view.state !== 'RUNNING') return;
    terminal.owner = null;
    terminal.view.state = 'STOPPING';
    terminal.view.reason = reason;
    try {
      terminal.process.kill();
    } catch {
      // An absent exit observation cannot certify that the process exited.
    }
  }

  private evictClosed() {
    for (const [id, terminal] of this.terminals) {
      if (this.terminals.size <= MAX_RETAINED) break;
      if (!active(terminal.view.state)) this.terminals.delete(id);
    }
  }

  async observeGrants(): Promise<void> {
    if (this.closing || !this.terminals.size) return;
    this.refreshAgain = true;
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.refreshAgain && !this.closing) {
        this.refreshAgain = false;
        await Promise.allSettled(
          [...this.terminals.values()]
            .filter(({ view }) => view.state === 'RUNNING')
            .map((terminal) => this.recheck(terminal)),
        );
      }
    } finally {
      this.refreshing = false;
    }
  }

  shutdown(): Promise<void> {
    this.closing = true;
    return (this.closePromise ??= this.closeAll());
  }

  private async closeAll() {
    await Promise.allSettled([...this.pending.values()].map(({ ready }) => ready));
    const live = [...this.terminals.values()].filter(({ view }) => active(view.state));
    for (const terminal of live) this.stop(terminal, 'daemon-shutdown');
    await Promise.race([
      Promise.all(live.map(({ closed }) => closed)),
      delay(5000, undefined, { ref: false }),
    ]);
  }
}
