import { describe, expect, it } from 'vitest';
import {
  DESTRUCTIVE_EXECUTABLES,
  isInside,
  isProtectedPath,
  outcomeOf,
  resolveSandbox,
  type SandboxAction,
  type SandboxContext,
} from '../packages/kernel/src/sandbox-policy.js';
import {
  PERMISSION_PRESETS,
  permissionPresetOf,
  type ApprovalPolicyMode,
  type SandboxMode,
} from '../packages/contracts/src/sandbox.js';

/**
 * The resolver is the only place that decides whether an action runs, so its
 * matrix is checked exhaustively rather than sampled: every sandbox mode against
 * every approval policy against every action shape.
 */

const ROOT = process.platform === 'win32' ? 'C:\\work\\proj' : '/work/proj';
const INSIDE = process.platform === 'win32' ? 'C:\\work\\proj\\src\\a.ts' : '/work/proj/src/a.ts';
const OUTSIDE = process.platform === 'win32' ? 'C:\\other\\b.ts' : '/other/b.ts';
const DATA_DIR = process.platform === 'win32' ? 'C:\\appdata\\horae' : '/appdata/horae';
const PROTECTED_FILE =
  process.platform === 'win32' ? 'C:\\Users\\me\\.ssh\\id_rsa' : '/Users/me/.ssh/id_rsa';

const MODES: SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];
const POLICIES: ApprovalPolicyMode[] = ['ask', 'auto', 'never'];

function context(mode: SandboxMode, approval: ApprovalPolicyMode): SandboxContext {
  return { mode, approval, roots: [ROOT], protectedPaths: [DATA_DIR] };
}

const ACTIONS: { name: string; action: SandboxAction }[] = [
  { name: 'workspace read', action: { kind: 'workspace-read' } },
  { name: 'workspace write', action: { kind: 'workspace-write' } },
  { name: 'fs read inside', action: { kind: 'fs-read', path: INSIDE } },
  { name: 'fs write inside', action: { kind: 'fs-write', path: INSIDE } },
  { name: 'fs write outside', action: { kind: 'fs-write', path: OUTSIDE } },
  { name: 'exec inside', action: { kind: 'exec', argv: ['git', 'status'], path: ROOT } },
  { name: 'exec outside', action: { kind: 'exec', argv: ['git', 'status'], path: OUTSIDE } },
];

/** Expected verdict per (mode, approval, action). Written out, not computed. */
const MATRIX: Record<SandboxMode, Record<ApprovalPolicyMode, Record<string, string>>> = {
  'read-only': {
    ask: {
      'workspace read': 'allowed',
      'workspace write': 'ask',
      'fs read inside': 'allowed',
      'fs write inside': 'ask',
      'fs write outside': 'ask',
      'exec inside': 'ask',
      'exec outside': 'ask',
    },
    auto: {
      'workspace read': 'allowed',
      'workspace write': 'ask',
      'fs read inside': 'allowed',
      'fs write inside': 'ask',
      'fs write outside': 'ask',
      'exec inside': 'ask',
      'exec outside': 'ask',
    },
    never: {
      'workspace read': 'allowed',
      'workspace write': 'denied',
      'fs read inside': 'allowed',
      'fs write inside': 'denied',
      'fs write outside': 'denied',
      'exec inside': 'denied',
      'exec outside': 'denied',
    },
  },
  'workspace-write': {
    ask: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'ask',
      'exec inside': 'allowed',
      'exec outside': 'ask',
    },
    auto: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'ask',
      'exec inside': 'allowed',
      'exec outside': 'ask',
    },
    never: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'denied',
      'exec inside': 'allowed',
      'exec outside': 'denied',
    },
  },
  'danger-full-access': {
    ask: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'allowed',
      'exec inside': 'allowed',
      'exec outside': 'allowed',
    },
    auto: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'allowed',
      'exec inside': 'allowed',
      'exec outside': 'allowed',
    },
    never: {
      'workspace read': 'allowed',
      'workspace write': 'allowed',
      'fs read inside': 'allowed',
      'fs write inside': 'allowed',
      'fs write outside': 'allowed',
      'exec inside': 'allowed',
      'exec outside': 'allowed',
    },
  },
};

describe('sandbox decision matrix', () => {
  const cases: [SandboxMode, ApprovalPolicyMode, string, SandboxAction, string][] = [];
  for (const mode of MODES)
    for (const approval of POLICIES)
      for (const { name, action } of ACTIONS)
        cases.push([mode, approval, name, action, MATRIX[mode][approval][name]!]);

  it('covers every mode x policy x action combination', () => {
    expect(cases).toHaveLength(MODES.length * POLICIES.length * ACTIONS.length);
    expect(cases).toHaveLength(63);
  });

  it.each(cases)('%s / %s / %s -> %s', (mode, approval, _name, action, expected) => {
    expect(resolveSandbox(context(mode, approval), action).verdict).toBe(expected);
  });

  it('never asks inside the boundary, which is the whole point of the change', () => {
    // `ask` must mean "ask about exceptions", not "ask before every write".
    const inside: SandboxAction[] = [
      { kind: 'workspace-read' },
      { kind: 'workspace-write' },
      { kind: 'fs-read', path: INSIDE },
      { kind: 'fs-write', path: INSIDE },
      { kind: 'exec', argv: ['git', 'status'], path: ROOT },
    ];
    for (const action of inside)
      expect(resolveSandbox(context('workspace-write', 'ask'), action).verdict).toBe('allowed');
  });

  it('refuses exactly what `ask` would have asked about, not more', () => {
    for (const { name, action } of ACTIONS) {
      const asked = resolveSandbox(context('workspace-write', 'ask'), action).verdict === 'ask';
      const refused = resolveSandbox(context('workspace-write', 'never'), action).verdict;
      if (asked) expect(refused).toBe('denied');
      else expect(refused).toBe('allowed');
    }
  });
});

describe('risk classification by state', () => {
  it('asks before writing a credential file in 请求批准 and 帮我批准', () => {
    for (const mode of ['workspace-write', 'danger-full-access'] as const)
      for (const approval of ['ask', 'auto'] as const) {
        const verdict = resolveSandbox(context(mode, approval), {
          kind: 'fs-write',
          path: PROTECTED_FILE,
        });
        expect(verdict.verdict).toBe('ask');
        expect(verdict.ruleId).toBe('protected-credential');
      }
  });

  it('lets 完全访问权限 write it without a question', () => {
    expect(
      resolveSandbox(context('danger-full-access', 'never'), {
        kind: 'fs-write',
        path: PROTECTED_FILE,
      }).verdict,
    ).toBe('allowed');
  });

  it('classifies app data, a drive root and the system tree as risk', () => {
    const write = (path: string, approval: ApprovalPolicyMode = 'auto') =>
      resolveSandbox(context('danger-full-access', approval), { kind: 'fs-write', path });
    expect(write(DATA_DIR).ruleId).toBe('protected-app-data');
    expect(write(DATA_DIR).verdict).toBe('ask');
    expect(write(process.platform === 'win32' ? 'C:\\' : '/').verdict).toBe('ask');
    if (process.platform === 'win32') {
      expect(write('C:\\Windows\\System32\\drivers\\etc\\hosts').ruleId).toBe('protected-system');
      expect(write('C:\\Program Files\\app\\x.dll').ruleId).toBe('protected-system');
    }
    expect(write(DATA_DIR, 'never').verdict).toBe('allowed');
  });

  it('classifies destructive executables and recursive deletion as risk', () => {
    const actions: SandboxAction[] = [
      { kind: 'exec', argv: ['diskpart'], path: ROOT },
      {
        kind: 'exec',
        argv: ['powershell', '-Command', 'Remove-Item -Recurse -Force C:\\work'],
        path: ROOT,
      },
      // Two spaces must not defeat the boundary match.
      { kind: 'exec', argv: ['rm', '', '-rf'], path: ROOT },
    ];
    for (const action of actions) {
      expect(resolveSandbox(context('workspace-write', 'ask'), action).verdict).toBe('ask');
      expect(resolveSandbox(context('workspace-write', 'never'), action).verdict).toBe('denied');
      expect(resolveSandbox(context('danger-full-access', 'auto'), action).verdict).toBe('ask');
      expect(resolveSandbox(context('danger-full-access', 'never'), action).verdict).toBe(
        'allowed',
      );
    }
  });

  it('refuses a relative fs path instead of guessing a root', () => {
    for (const mode of MODES)
      for (const approval of POLICIES)
        for (const kind of ['fs-read', 'fs-write'] as const)
          expect(resolveSandbox(context(mode, approval), { kind, path: 'src/a.ts' }).ruleId).toBe(
            'path-not-absolute',
          );
  });

  it('refuses an exec with no working directory rather than assuming one', () => {
    expect(
      resolveSandbox(context('workspace-write', 'ask'), { kind: 'exec', argv: ['git', 'status'] })
        .ruleId,
    ).toBe('path-not-absolute');
  });

  it('does not treat an innocent command as destructive', () => {
    for (const argv of [
      ['git', 'status'],
      ['git', 'commit', '-m', 'format the parser'],
      ['node', '--version'],
      ['npm', 'run', 'format'],
    ])
      expect(
        resolveSandbox(context('workspace-write', 'never'), { kind: 'exec', argv, path: ROOT })
          .verdict,
      ).toBe('allowed');
  });

  it('keeps the destructive list free of duplicates and lowercase', () => {
    expect(new Set(DESTRUCTIVE_EXECUTABLES).size).toBe(DESTRUCTIVE_EXECUTABLES.length);
    for (const name of DESTRUCTIVE_EXECUTABLES) expect(name).toBe(name.toLowerCase());
  });
});

describe('outcome mapping', () => {
  it('lets an allowed action through exactly once', () => {
    expect(outcomeOf('allowed', 'ask')).toBe('allowed-once');
    expect(outcomeOf('allowed', 'never')).toBe('allowed-once');
  });

  it('turns a refusal into a rejection the model can read, never a hang', () => {
    expect(outcomeOf('denied', 'ask')).toBe('rejected');
    expect(outcomeOf('denied', 'never')).toBe('rejected');
  });

  it('turns a question nobody can answer into unavailable instead of waiting', () => {
    expect(outcomeOf('ask', 'ask', 'none')).toBe('unavailable');
    expect(outcomeOf('ask', 'ask', 'ui')).toBe('pending');
    expect(outcomeOf('ask', 'never', 'ui')).toBe('rejected');
  });
});

describe('path containment', () => {
  it('does not treat a sibling directory with a shared prefix as inside', () => {
    const sibling = ROOT + '-other';
    expect(isInside(sibling, ROOT)).toBe(false);
    expect(isInside(ROOT, ROOT)).toBe(true);
    expect(isInside(INSIDE, ROOT)).toBe(true);
  });

  it('resolves traversal before comparing', () => {
    const escaped = ROOT + '\\..\\..\\other\\x.ts';
    if (process.platform === 'win32') expect(isInside(escaped, ROOT)).toBe(false);
  });

  it('treats a case-only difference as the same directory on Windows', () => {
    if (process.platform !== 'win32') return;
    expect(isInside('C:\\WORK\\PROJ\\a.ts', ROOT)).toBe(true);
    expect(isProtectedPath('c:\\windows\\system32\\x').protected).toBe(true);
  });
});

describe('preset derivation', () => {
  it('derives every declared preset from its knob pair', () => {
    for (const preset of PERMISSION_PRESETS)
      expect(permissionPresetOf(preset.sandbox, preset.approval)).toBe(preset.id);
  });

  it('reports custom for a pair no preset declares, and custom is not selectable', () => {
    expect(permissionPresetOf('read-only', 'never')).toBe('custom');
    expect(PERMISSION_PRESETS.some((preset) => (preset.id as string) === 'custom')).toBe(false);
  });

  it('gives every preset a label and a summary a person can act on', () => {
    for (const preset of PERMISSION_PRESETS) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.summary.length).toBeGreaterThan(10);
    }
  });
});
