import { isAbsolute, normalize, resolve, sep } from 'node:path';
import type { ApprovalPolicyMode, SandboxMode } from '../../contracts/src/sandbox.js';

/**
 * The permission resolver: one pure function, no I/O, no store.
 *
 * Every execution entry point asks this the same question, and nothing else
 * decides. Keeping it pure is what makes the decision matrix testable without a
 * running engine, and it is why the matrix can be exhaustive instead of sampled.
 *
 * Order of the rules matters:
 *
 *   1. hard denials        - never unlocked by any preset, and the list only grows
 *   2. sandbox coverage    - is this action inside the boundary at all
 *   3. inside -> allow     - the common case produces NO approval request
 *   4. outside -> ask      - `ask` asks; `never` refuses, as a tool error
 *
 * One correction to the original design: Horae's working copy is **content
 * addressed** (`workspace-revision` holds a manifest of artifact hashes), not a
 * directory on disk. So `workspace.edit` is already structurally confined to the
 * project namespace and needs no filesystem root; the filesystem boundary only
 * matters for actions that touch real paths - host execution, and later git and
 * worktrees. `workspace-write` therefore means two different checks depending on
 * the action, and the action kind says which.
 */

export type SandboxActionKind =
  | 'workspace-read' // read from the content-addressed working copy
  | 'workspace-write' // write inside the content-addressed working copy
  /** Run inside the isolated execution image; not a host filesystem path. */
  | 'execution-environment'
  | 'fs-read' // read a real filesystem path
  | 'fs-write' // write a real filesystem path
  | 'exec' // run a host process; `path` is its working directory
  | 'network';

export interface SandboxAction {
  kind: SandboxActionKind;
  /** Absolute path for the `fs-*` kinds; the working directory for `exec`. */
  path?: string;
  /** Command line for `exec`. Matched literally: Horae never uses a shell. */
  argv?: readonly string[];
  /** Hostname for `network`. */
  host?: string;
}

export type SandboxVerdict = 'allowed' | 'ask' | 'denied';

export interface SandboxDecision {
  verdict: SandboxVerdict;
  /** Stable id so a decision can be audited and filtered without parsing prose. */
  ruleId: string;
  reason: string;
}

export interface SandboxContext {
  mode: SandboxMode;
  approval: ApprovalPolicyMode;
  /** Absolute, already-validated writable roots (granted host-exec roots, worktrees). */
  roots: readonly string[];
  /** Absolute paths no mode unlocks, e.g. the app's own data directory. */
  protectedPaths?: readonly string[];
}

const ALLOW: SandboxDecision = { verdict: 'allowed', ruleId: 'sandbox-allow', reason: '' };

function decision(verdict: SandboxVerdict, ruleId: string, reason: string): SandboxDecision {
  return { verdict, ruleId, reason };
}

/**
 * Absolute paths the model never gets to write, whatever the preset.
 *
 * These are credential stores and OS directories: writing them is not "more
 * permission", it is a different security boundary, so no confirmation dialog may
 * unlock them either.
 */
export const PROTECTED_PATH_SEGMENTS: readonly string[] = Object.freeze([
  '\\.ssh\\',
  '\\.ssh',
  '\\.aws',
  '\\.kube',
  '\\.gnupg',
  '\\.docker\\config.json',
  '\\.git-credentials',
  '\\.npmrc',
  '\\.pypirc',
  '\\appdata\\locallow\\microsoft\\credentials',
  '\\appdata\\roaming\\microsoft\\credentials',
  '\\appdata\\local\\microsoft\\credentials',
]);

/** Whole trees that are never a working copy. Matched against the path after the drive. */
export const PROTECTED_PATH_PREFIXES: readonly string[] = Object.freeze([
  '\\windows',
  '\\program files',
  '\\program files (x86)',
  '\\programdata\\microsoft\\crypto',
  '\\$recycle.bin',
  '\\system volume information',
]);

/**
 * Executables that are destructive by category rather than by argument.
 *
 * The list is Windows-aware on purpose: the previous blocklist was POSIX-shaped
 * and covered only three Windows commands, so `Remove-Item -Recurse -Force` and
 * `diskpart` were not recognised at all.
 */
export const DESTRUCTIVE_EXECUTABLES: readonly string[] = Object.freeze([
  'bcdedit',
  'bootrec',
  'cipher',
  'clear-disk',
  'dd',
  'diskpart',
  'fdisk',
  'format',
  'format-volume',
  'initialize-disk',
  'mkfs',
  'net',
  'netsh',
  'reg',
  'regedit',
  'remove-partition',
  'sc',
  'schtasks',
  'set-executionpolicy',
  'shutdown',
  'stop-computer',
  'restart-computer',
  'takeown',
  'vssadmin',
  'wbadmin',
]);

/**
 * Recursive/forced deletion, in both shells and both spellings.
 *
 * Matched on word boundaries rather than as a substring: a substring test is
 * bypassed by `rm  -rf` (two spaces) and by `IFS=, rm` in a shell.
 */
const RECURSIVE_DELETE =
  /(?:^|[\s;&|])(?:rm|rmdir|rd|del|erase|remove-item|ri)(?:\s|$)|(?:^|\s)(?:-recurse|-rf|-fr|-r|--recursive|\/s|\/f|\/q)(?:\s|$)/i;

function executableOf(argv: readonly string[]): string {
  const first = argv[0] ?? '';
  const base = first.split(/[\\/]/).pop() ?? first;
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, '').toLowerCase();
}

export function normalizeForCompare(path: string): string {
  const normal = normalize(resolve(path));
  // Windows paths are case-insensitive; comparing raw case would let `C:\Work`
  // and `C:\work` disagree about whether they are the same directory.
  return process.platform === 'win32' ? normal.toLowerCase() : normal;
}

export function isInside(path: string, root: string): boolean {
  const target = normalizeForCompare(path);
  const base = normalizeForCompare(root);
  if (target === base) return true;
  return target.startsWith(base.endsWith(sep) ? base : base + sep);
}

export interface ProtectedVerdict {
  protected: boolean;
  ruleId: string;
  reason: string;
}

export function isProtectedPath(
  path: string,
  protectedPaths: readonly string[] = [],
): ProtectedVerdict {
  let target: string;
  try {
    target = normalizeForCompare(path);
  } catch {
    return { protected: true, ruleId: 'protected-path-invalid', reason: '路径无法解析' };
  }
  for (const extra of protectedPaths)
    if (isInside(target, extra))
      return { protected: true, ruleId: 'protected-app-data', reason: '这是应用自己的数据目录' };
  const guardedPath = target.replaceAll('/', '\\');
  for (const segment of PROTECTED_PATH_SEGMENTS)
    if (guardedPath.includes(segment))
      return { protected: true, ruleId: 'protected-credential', reason: '这是凭据目录或文件' };
  const afterDrive = guardedPath.replace(/^[a-z]:/, '');
  for (const prefix of PROTECTED_PATH_PREFIXES)
    if (afterDrive === prefix || afterDrive.startsWith(prefix + '\\'))
      return { protected: true, ruleId: 'protected-system', reason: '这是操作系统目录' };
  // A drive root itself is never a target: it is every file on the machine.
  if (/^[a-z]:\\?$/.test(target))
    return { protected: true, ruleId: 'protected-drive-root', reason: '不能把整个磁盘当作目标' };
  return { protected: false, ruleId: '', reason: '' };
}

function requireAbsolute(path: string | undefined): SandboxDecision | null {
  if (typeof path !== 'string' || !isAbsolute(path))
    return decision('denied', 'path-not-absolute', '需要绝对路径才能判定边界');
  return null;
}

/**
 * Facts that make one action risky, independent of where it lands.
 *
 * `invalid` is a harness error (nobody can judge an unresolvable path), while
 * `risk` is a question only a person can answer. Neither is a hard denial: the
 * three states differ exactly in who answers those questions.
 */
function precheck(
  action: SandboxAction,
  protectedPaths: readonly string[],
): { verdict: 'denied' | 'ask'; ruleId: string; reason: string } | null {
  if (action.kind === 'fs-read' || action.kind === 'fs-write') {
    const invalid = requireAbsolute(action.path);
    if (invalid) return { verdict: 'denied', ruleId: invalid.ruleId, reason: invalid.reason };
  }
  if (action.kind === 'fs-write') {
    const guarded = isProtectedPath(action.path!, protectedPaths);
    if (guarded.protected)
      return { verdict: 'ask', ruleId: guarded.ruleId, reason: guarded.reason };
  }
  if (action.kind === 'exec') {
    const argv = action.argv ?? [];
    if (argv.length === 0)
      return { verdict: 'denied', ruleId: 'command-empty', reason: '没有要执行的命令' };
    if (DESTRUCTIVE_EXECUTABLES.includes(executableOf(argv)))
      return { verdict: 'ask', ruleId: 'destructive-command', reason: '这是破坏性系统命令' };
    if (RECURSIVE_DELETE.test(argv.join(' ')))
      return { verdict: 'ask', ruleId: 'recursive-delete', reason: '递归或强制删除属于不可逆操作' };
    for (const argument of argv) {
      if (!/^[a-z]:[\\/]/i.test(argument)) continue;
      const guarded = isProtectedPath(argument, protectedPaths);
      if (guarded.protected)
        return { verdict: 'ask', ruleId: guarded.ruleId, reason: guarded.reason };
    }
  }
  return null;
}

/**
 * Decide one action.
 *
 * `roots` are absolute and pre-validated by the caller; this function does not
 * stat the filesystem, so it cannot be fooled by a symlink it never sees - the
 * caller resolves those, or refuses, before asking.
 *
 * The three states share one risk classifier:
 * - `full` ignores both the boundary and the questions;
 * - `auto` ignores the boundary and asks about classified risks;
 * - `ask` keeps the boundary and asks about anything outside it.
 */
export function resolveSandbox(context: SandboxContext, action: SandboxAction): SandboxDecision {
  const protectedPaths = context.protectedPaths ?? [];
  const pre = precheck(action, protectedPaths);
  if (pre?.verdict === 'denied') return decision('denied', pre.ruleId, pre.reason);

  // full: no boundary and no questions. auto (and the legacy danger + ask pair):
  // no boundary, but a risk still asks.
  if (context.mode === 'danger-full-access') {
    if (context.approval !== 'never' && pre) return decision('ask', pre.ruleId, pre.reason);
    return ALLOW;
  }

  // Network is not a sandbox concern: an explicit per-task domain grant decides
  // it, and conflating the two would make `workspace-write` refuse a fetch the
  // user already authorised. The engine checks the grant on its own path.
  if (action.kind === 'network') return decision('allowed', 'network-governed-by-grant', '');

  // Reading is allowed outside a write boundary too; that is what makes read-only
  // review useful instead of useless.
  if (action.kind === 'workspace-read' || action.kind === 'fs-read') return ALLOW;

  // Legacy read-only boundary: any write or execution is a question (or refused).
  if (context.mode === 'read-only')
    return context.approval === 'never'
      ? decision('denied', 'read-only-write', '只读模式拒绝写入与执行')
      : decision('ask', 'read-only-write', '只读模式下需要你批准一次写入或执行');

  if (pre)
    return context.approval === 'never'
      ? decision('denied', pre.ruleId, pre.reason)
      : decision('ask', pre.ruleId, pre.reason);

  // workspace-write: the working copy and its execution image stay silent.
  if (action.kind === 'workspace-write' || action.kind === 'execution-environment') return ALLOW;

  if (action.kind === 'fs-write') {
    const inside = context.roots.some((root) => isInside(action.path!, root));
    return inside
      ? ALLOW
      : context.approval === 'never'
        ? decision('denied', 'outside-workspace', '目标在工作副本之外，当前策略不能写入')
        : decision('ask', 'outside-workspace', '目标在工作副本之外');
  }

  // exec
  const invalid = requireAbsolute(action.path);
  if (invalid) return invalid;
  const inside = context.roots.some((root) => isInside(action.path!, root));
  return inside
    ? ALLOW
    : context.approval === 'never'
      ? decision('denied', 'outside-exec-root', '目标在工作副本之外，当前策略不能写入')
      : decision('ask', 'outside-exec-root', '目标在工作副本之外');
}

/**
 * How a resolver verdict becomes an approval outcome.
 *
 * `ask` with nobody listening is `unavailable`, not a hang: a headless run has no
 * way to answer, so waiting would stall the task with no possible resolution.
 */
export function outcomeOf(
  verdict: SandboxVerdict,
  approval: ApprovalPolicyMode,
  responder: 'ui' | 'none' | 'auto-review' = 'ui',
): 'allowed-once' | 'rejected' | 'unavailable' | 'pending' {
  if (verdict === 'allowed') return 'allowed-once';
  if (verdict === 'denied') return 'rejected';
  if (approval === 'never') return 'rejected';
  if (responder === 'none') return 'unavailable';
  if (responder === 'auto-review') return 'allowed-once';
  return 'pending';
}
