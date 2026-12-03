import { HoraeError, type Task } from '../../contracts/src/index.js';
import {
  DEFAULT_PERMISSION_MODE,
  GetPermissionStateInputSchema,
  PERMISSION_MODE_KNOBS,
  PERMISSION_PRESETS,
  PermissionStateViewSchema,
  SetPermissionInputSchema,
  permissionModeOf,
  type ApprovalPolicyMode,
  type PermissionMode,
  type PermissionStateView,
  type SandboxMode,
} from '../../contracts/src/sandbox.js';
import {
  PROTECTED_PATH_SEGMENTS,
  PROTECTED_PATH_PREFIXES,
  type SandboxContext,
} from './sandbox-policy.js';
import type { Store } from '../../storage/src/index.js';
import { setToolRuleLayer, toolRuleView } from './tool-rule-state.js';

export const PERMISSION_STATE_KIND = 'permission-state';

/**
 * One task's frozen permission state.
 *
 * New tasks store one of the three modes. Records written by the four-preset era
 * keep their explicit knob pair: reading maps it to the nearest mode for display,
 * but never widens or narrows the boundary behind the person's back.
 */
export interface PermissionState {
  taskId: string;
  mode: PermissionMode;
  /** Effective boundary, derived from `mode` or carried over from a legacy record. */
  sandbox: SandboxMode;
  /** Effective interruption budget, derived or carried over. */
  approval: ApprovalPolicyMode;
  /** True when the pair came from the four-preset era rather than a mode. */
  legacy: boolean;
  revision: number;
  updatedAt: string;
  /** When the user last accepted the full-access warning; `null` while unacknowledged. */
  dangerAcknowledgedAt: string | null;
}

/** Shape written before the three-state refactor. */
interface LegacyPermissionState {
  sandbox?: SandboxMode;
  approval?: ApprovalPolicyMode;
}

export interface PermissionHost {
  task(id: string): Task;
  /** Absolute roots a `workspace-write` boundary covers for this task. */
  grantedRoots(taskId: string): readonly string[];
  /** Absolute paths the app never lets a tool overwrite. */
  protectedPaths(): readonly string[];
}

const now = (): string => new Date().toISOString();

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Read-only view of the protected list, so the settings page can show it verbatim. */
export function protectedPathList(dataDir: string): string[] {
  return [
    dataDir,
    ...PROTECTED_PATH_SEGMENTS.map((segment) => segment.replace(/^\\/, '')),
    ...PROTECTED_PATH_PREFIXES.map((prefix) => prefix.replace(/^\\/, '')),
  ].slice(0, 64);
}

/** Absent means "never configured": the default mode applies, not an error. */
export function readPermissionState(
  store: Pick<Store, 'getRecord'>,
  taskId: string,
): PermissionState {
  const stored = store.getRecord<
    PermissionState & LegacyPermissionState & { mode?: PermissionMode }
  >(PERMISSION_STATE_KIND, taskId);
  if (!stored) {
    const knobs = PERMISSION_MODE_KNOBS[DEFAULT_PERMISSION_MODE];
    return {
      taskId,
      mode: DEFAULT_PERMISSION_MODE,
      sandbox: knobs.sandbox,
      approval: knobs.approval,
      legacy: false,
      revision: 0,
      updatedAt: '',
      dangerAcknowledgedAt: null,
    };
  }
  if (stored.mode) {
    const knobs = PERMISSION_MODE_KNOBS[stored.mode];
    return {
      taskId,
      mode: stored.mode,
      sandbox: knobs.sandbox,
      approval: knobs.approval,
      legacy: false,
      revision: stored.revision,
      updatedAt: stored.updatedAt,
      dangerAcknowledgedAt: stored.dangerAcknowledgedAt ?? null,
    };
  }
  /*
   * Four-preset record: keep the exact knobs it was written with. Mapping them
   * to a mode here would turn `read-only · never` into a writable profile.
   */
  const sandbox = stored.sandbox ?? PERMISSION_MODE_KNOBS.ask.sandbox;
  const approval = stored.approval ?? PERMISSION_MODE_KNOBS.ask.approval;
  return {
    taskId,
    mode: permissionModeOf(sandbox, approval),
    sandbox,
    approval,
    legacy: true,
    revision: stored.revision,
    updatedAt: stored.updatedAt,
    dangerAcknowledgedAt: stored.dangerAcknowledgedAt ?? null,
  };
}

export class PermissionAuthority {
  constructor(
    private readonly store: Store,
    private readonly host: PermissionHost,
  ) {}

  get(taskId: string): PermissionState {
    return readPermissionState(this.store, taskId);
  }

  context(taskId: string): SandboxContext {
    const state = this.get(taskId);
    return {
      mode: state.sandbox,
      approval: state.approval,
      roots: [...this.host.grantedRoots(taskId)],
      protectedPaths: [...this.host.protectedPaths()],
    };
  }

  view(taskId: string): PermissionStateView {
    const state = this.get(taskId);
    return PermissionStateViewSchema.parse({
      taskId,
      preset: state.mode,
      mode: state.mode,
      sandbox: state.sandbox,
      approval: state.approval,
      // Process-level rules only: claiming a stronger guarantee than we have is
      // worse than naming the gap.
      enforcement: 'partial',
      policy: {
        mode: state.sandbox,
        workspaceRoot: this.host.grantedRoots(taskId)[0] ?? null,
        extraRoots: this.host.grantedRoots(taskId).slice(1),
        enforcement: 'partial',
      },
      protectedPaths: protectedPathList(this.store.dataDir),
      requiresConfirmation: state.mode === 'full' && state.dangerAcknowledgedAt === null,
      revision: state.revision,
      updatedAt: state.updatedAt === '' ? new Date(0).toISOString() : state.updatedAt,
      toolRules: toolRuleView(this.store, taskId),
    });
  }

  /** The three states are a closed set; `custom` is never a selection target. */
  static presets(): typeof PERMISSION_PRESETS {
    return PERMISSION_PRESETS;
  }

  /**
   * Write a mode (preferred), or a legacy knob pair for old callers.
   *
   * Zero net change produces no record and no revision bump, so an in-flight run
   * sees nothing to re-read.
   */
  set(raw: unknown): PermissionStateView {
    const input = SetPermissionInputSchema.parse(raw);
    const current = this.get(input.taskId);
    if (current.revision !== input.expectedRevision)
      fail('VERSION_CONFLICT', 'Permission state changed; read the task again');
    if (input.ruleEdit) {
      setToolRuleLayer(this.store, input.taskId, input.ruleEdit);
      return this.view(input.taskId);
    }

    const writesMode = input.mode !== undefined;
    const sandbox = input.sandbox ?? current.sandbox;
    const approval = input.approval ?? current.approval;
    const mode = input.mode ?? permissionModeOf(sandbox, approval);
    /*
     * 帮我批准 also runs without a path boundary, so the boundary alone cannot
     * require the warning. Only the state that stops asking does.
     */
    const needsConfirmation = writesMode
      ? mode === 'full'
      : sandbox === 'danger-full-access' && approval === 'never';
    if (needsConfirmation && input.confirmed !== true)
      fail('PERMISSION_CONFIRMATION_REQUIRED', '完全访问需要一次显式确认');
    const unchanged = writesMode
      ? current.mode === mode && !current.legacy
      : current.sandbox === sandbox && current.approval === approval;
    if (unchanged) return this.view(input.taskId);
    const next = {
      taskId: input.taskId,
      ...(writesMode ? { mode } : { sandbox, approval }),
      revision: current.revision + 1,
      updatedAt: now(),
      dangerAcknowledgedAt: needsConfirmation ? now() : current.dangerAcknowledgedAt,
    };
    this.store.putRecord(PERMISSION_STATE_KIND, input.taskId, next);
    this.store.appendEvent({
      taskId: input.taskId,
      type: 'PermissionStateChanged',
      payload: {
        from: { mode: current.mode },
        to: { mode },
        preset: mode,
        revision: next.revision,
      },
    });
    return this.view(input.taskId);
  }

  /** Read-only entry point used by the IPC layer. */
  read(raw: unknown): PermissionStateView {
    return this.view(GetPermissionStateInputSchema.parse(raw).taskId);
  }
}
