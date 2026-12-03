import { z } from 'zod';
import { ToolRuleEditSchema, ToolRuleViewSchema } from './tool-rules.js';
import { IdentifierSchema } from './index.js';

/**
 * Monotonic per-task counter, starting at 0.
 *
 * Not `RevisionSchema`: that one starts at 1 because task revisions begin at 1,
 * while a permission state may legitimately have never been written. Approval
 * policy uses the same shape for the same reason.
 */
const PermissionRevisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Three user-facing permission states, matching Codex's menu and Kimi's
 * manual / auto / yolo modes.
 *
 * The low-level pair still exists because the decision matrix needs a boundary
 * and an interruption budget separately; a mode is a named bundle of both.
 *
 * - **ask** answers *may this run at all* with the working copy: edits inside it
 *   run, anything outside asks.
 * - **auto** removes the path boundary and asks only about actions the sandbox
 *   classified as risky (protected paths, destructive commands).
 * - **full** removes the boundary and the questions.
 *
 * Legacy pairs from the four-preset era are mapped on read; they are never
 * rewritten behind the person's back.
 */
export const SandboxModeSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
export type SandboxMode = z.infer<typeof SandboxModeSchema>;

export const ApprovalPolicyModeSchema = z.enum(['ask', 'auto', 'never']);
export type ApprovalPolicyMode = z.infer<typeof ApprovalPolicyModeSchema>;

export const PERMISSION_MODES = ['ask', 'auto', 'full'] as const;
export const PermissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const PERMISSION_MODE_KNOBS: Readonly<
  Record<PermissionMode, { sandbox: SandboxMode; approval: ApprovalPolicyMode }>
> = Object.freeze({
  ask: { sandbox: 'workspace-write', approval: 'ask' },
  auto: { sandbox: 'danger-full-access', approval: 'auto' },
  full: { sandbox: 'danger-full-access', approval: 'never' },
});

/**
 * Closed result set. Every caller fails closed on anything that is not
 * `allowed-once`, and `unavailable` exists so a headless run is a decision
 * rather than a hang.
 */
export const ApprovalOutcomeSchema = z.enum([
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
]);
export type ApprovalOutcome = z.infer<typeof ApprovalOutcomeSchema>;

/**
 * Whether the boundary is actually enforced by the OS.
 *
 * `partial` means the decision is made by this process from path and command
 * rules: a determined tool could still reach outside. The UI has to say so —
 * claiming a sandbox we do not have is worse than reporting the gap.
 */
export const SandboxEnforcementSchema = z.enum(['full', 'partial']);
export type SandboxEnforcement = z.infer<typeof SandboxEnforcementSchema>;

export const PERMISSION_PRESET_IDS = ['ask', 'auto', 'full', 'custom'] as const;
export const PermissionPresetIdSchema = z.enum(PERMISSION_PRESET_IDS);
export type PermissionPresetId = z.infer<typeof PermissionPresetIdSchema>;

/** Stored ids from the four-preset era; accepted on read, never offered again. */
const LEGACY_PRESET_IDS: Readonly<Record<string, PermissionPresetId>> = Object.freeze({
  'workspace-write.ask': 'ask',
  'workspace-write.never': 'ask',
  'read-only.ask': 'ask',
  'danger-full-access.never': 'full',
  'danger-full-access.ask': 'auto',
});
export function normalizePermissionPresetId(value: string): PermissionPresetId {
  return LEGACY_PRESET_IDS[value] ?? PermissionPresetIdSchema.safeParse(value).data ?? 'custom';
}

/**
 * A preset the UI may offer as a choice.
 *
 * `custom` is derived from a knob pair that matches no preset, so it is a state
 * to report, never an option to select.
 */
export type SelectablePermissionPreset = PermissionMode;

export const PERMISSION_PRESETS: readonly {
  id: PermissionMode;
  label: string;
  summary: string;
  sandbox: SandboxMode;
  approval: ApprovalPolicyMode;
}[] = Object.freeze([
  {
    id: 'ask',
    label: '请求批准',
    summary: '编辑外部文件和使用互联网时始终询问',
    sandbox: 'workspace-write',
    approval: 'ask',
  },
  {
    id: 'auto',
    label: '帮我批准',
    summary: '仅对检测到的风险操作请求批准',
    sandbox: 'danger-full-access',
    approval: 'auto',
  },
  {
    id: 'full',
    label: '完全访问权限',
    summary: '可不受限制地访问互联网和你电脑上的任何文件',
    sandbox: 'danger-full-access',
    approval: 'never',
  },
]);

/** Derive the preset a pair of knob values corresponds to; `custom` is never selectable. */
export function permissionPresetOf(
  sandbox: SandboxMode,
  approval: ApprovalPolicyMode,
): PermissionPresetId {
  return (
    PERMISSION_PRESETS.find((preset) => preset.sandbox === sandbox && preset.approval === approval)
      ?.id ?? 'custom'
  );
}

/** Nearest user-facing state for a legacy or derived knob pair. */
export function permissionModeOf(
  sandbox: SandboxMode,
  approval: ApprovalPolicyMode,
): PermissionMode {
  const preset = permissionPresetOf(sandbox, approval);
  if (preset !== 'custom') return preset;
  if (sandbox === 'danger-full-access') return approval === 'never' ? 'full' : 'auto';
  return 'ask';
}

export const SandboxPolicyViewSchema = z.strictObject({
  mode: SandboxModeSchema,
  /** The working copy the boundary is anchored on; `null` until a workspace exists. */
  workspaceRoot: z.string().min(1).max(1_024).nullable(),
  extraRoots: z.array(z.string().min(1).max(1_024)).max(16),
  enforcement: SandboxEnforcementSchema,
});
export type SandboxPolicyView = z.infer<typeof SandboxPolicyViewSchema>;

/** One task's frozen permission state. `revision` advances on every change. */
export const PermissionStateViewSchema = z.strictObject({
  taskId: IdentifierSchema,
  preset: PermissionPresetIdSchema,
  mode: PermissionModeSchema,
  sandbox: SandboxModeSchema,
  approval: ApprovalPolicyModeSchema,
  enforcement: SandboxEnforcementSchema,
  policy: SandboxPolicyViewSchema,
  /** Absolute paths no preset can unlock, shown read-only in the settings page. */
  protectedPaths: z.array(z.string().min(1).max(1_024)).max(64),
  /** True while a `full` confirmation is outstanding. */
  requiresConfirmation: z.boolean(),
  revision: PermissionRevisionSchema,
  updatedAt: z.string(),
  toolRules: ToolRuleViewSchema.optional(),
});
export type PermissionStateView = z.infer<typeof PermissionStateViewSchema>;

export const GetPermissionStateInputSchema = z.strictObject({ taskId: IdentifierSchema });

export const SetPermissionInputSchema = z
  .strictObject({
    taskId: IdentifierSchema,
    expectedRevision: PermissionRevisionSchema,
    /** The three-state control. Preferred over the legacy knobs below. */
    mode: PermissionModeSchema.optional(),
    /**
     * Legacy knob writes, still accepted for old callers. They are converted to
     * the nearest mode; the pair stored on the task is always one of the three.
     */
    sandbox: SandboxModeSchema.optional(),
    approval: ApprovalPolicyModeSchema.optional(),
    ruleEdit: ToolRuleEditSchema.optional(),
    /** Set only for `full`; the renderer collects it after a confirm dialog. */
    confirmed: z.boolean().default(false),
  })
  .refine(
    (value) => {
      const selectsMode =
        value.mode !== undefined || value.sandbox !== undefined || value.approval !== undefined;
      return value.ruleEdit ? !selectsMode : selectsMode;
    },
    { message: 'Choose a permission mode' },
  );
export type SetPermissionInput = z.infer<typeof SetPermissionInputSchema>;

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'ask';
export const DEFAULT_SANDBOX_MODE: SandboxMode = PERMISSION_MODE_KNOBS.ask.sandbox;
export const DEFAULT_APPROVAL_POLICY: ApprovalPolicyMode = PERMISSION_MODE_KNOBS.ask.approval;

/**
 * Capability ids whose grant the mode replaces.
 *
 * `host.exec` and `net.fetch` keep their explicit grants (a directory root or a
 * domain allowlist is a boundary the sandbox cannot infer); `workspace.edit` and
 * `workspace.run` no longer need a per-task grant, because the mode decides them.
 */
export const SANDBOX_GOVERNED_CAPABILITIES: readonly string[] = Object.freeze([
  'workspace.edit',
  'workspace.run',
  'workspace.read',
  'workspace.list',
  'workspace.search',
]);
