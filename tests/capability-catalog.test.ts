import { execFileSync } from 'node:child_process';
import { desktopIpcInventory } from '../scripts/desktop-ipc-inventory.js';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  CAPABILITY_IDS,
  CapabilityDescriptorSchema,
  findCapability,
} from '../packages/contracts/src/capabilities.js';

/**
 * The desktop IPC surface is maintained as four hand-written lists:
 *   1. `DesktopCallSchema` (apps/desktop/src/shared/security.ts) — the allowlist
 *   2. handler keys of the typed tables in `main/ipc-*.ts`
 *   3. `invoke('method', …)` entries in the preload bridge
 *   4. the desktop and backend task transport maps in packages/control/src
 *
 * register-ipc also checks that the combined main handler table is exhaustive.
 * Exercise the actual schema and check the independently maintained bridge and
 * transport registrations so omissions remain visible in the test suite.
 */

describe('capability catalog', () => {
  it('parses every descriptor and keeps ids unique', () => {
    for (const capability of CAPABILITIES) {
      expect(() => CapabilityDescriptorSchema.parse(capability)).not.toThrow();
    }
    expect(new Set(CAPABILITY_IDS).size).toBe(CAPABILITY_IDS.length);
  });

  it('uses the namespace.segment shape every call site expects', () => {
    for (const id of CAPABILITY_IDS) {
      expect(id).toMatch(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/);
    }
  });

  it('resolves ids through the lookup helper', () => {
    for (const id of CAPABILITY_IDS) expect(findCapability(id)?.id).toBe(id);
    expect(findCapability('no.such.capability')).toBeUndefined();
  });

  it('declares at least one surface per capability', () => {
    for (const capability of CAPABILITIES) expect(capability.surfaces.length).toBeGreaterThan(0);
  });
});

describe('desktop IPC surface parity', () => {
  const { schema, main, preload, controlRoute } = desktopIpcInventory();

  it('has a non-empty allowlist', () => {
    expect(schema.length).toBeGreaterThan(100);
  });

  it('keeps main switch, preload bridge and schema in sync', () => {
    expect(main).toEqual(schema);
    expect(preload).toEqual(schema);
  });

  it('routes every non-native method into the control transport', () => {
    const missing = schema.filter((method) => !controlRoute(method).registered);
    expect(missing).toEqual([]);
  });
});

it('checks registered tools, kernel operations and native IPC actions by their owning paths', () => {
  const result = execFileSync(
    process.execPath,
    ['scripts/capability-check.mjs', '--all', 'getUserHostExec'],
    { encoding: 'utf8' },
  );
  expect(result).toContain('OK agent.delegate');
  expect(result).toContain('OK fixture.produce');
  expect(result).toContain('OK getUserHostExec');
  expect(result).toContain('desktop.userHostExec');
});
