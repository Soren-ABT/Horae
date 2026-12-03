import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { HoraeError } from '../packages/contracts/src/index.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import {
  DESKTOP_ERROR_CODES,
  DesktopEnvelopeSchema,
  toDesktopError,
} from '../packages/contracts/src/desktop-envelope.js';
import {
  DESKTOP_EVENT_CHANNEL,
  DesktopEventSchema,
} from '../packages/contracts/src/desktop-events.js';
import {
  SettingsPatchInputSchema,
  SettingsResetResultSchema,
} from '../packages/contracts/src/settings.js';

const SNAPSHOT = { revision: 3, values: { appearance: { uiScale: 1 } } };

describe('desktop error envelope', () => {
  it('closes the union: success carries data, failure carries a coded error', () => {
    expect(DesktopEnvelopeSchema.parse({ ok: true, data: { any: 'thing' } })).toEqual({
      ok: true,
      data: { any: 'thing' },
    });
    expect(
      DesktopEnvelopeSchema.parse({ ok: false, error: { code: 'NOT_FOUND', message: '没找到' } }),
    ).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: '没找到' } });
    expect(() =>
      DesktopEnvelopeSchema.parse({ ok: true, data: 1, error: { code: 'X', message: 'y' } }),
    ).toThrow();
    expect(() =>
      DesktopEnvelopeSchema.parse({ ok: false, error: { code: 'lowercase', message: 'y' } }),
    ).toThrow();
  });

  it('keeps a HoraeError code instead of flattening it to a message', () => {
    expect(
      toDesktopError(new HoraeError('VERSION_CONFLICT', '版本已变化', { revision: 9 })),
    ).toEqual({ code: 'VERSION_CONFLICT', message: '版本已变化', details: { revision: 9 } });
  });

  it('keeps a plain coded rejection, which is how main raises settings conflicts', () => {
    const conflict = Object.assign(new Error('设置已被其他页面修改，请刷新后重试'), {
      code: 'SETTINGS_VERSION_CONFLICT',
    });
    expect(toDesktopError(conflict)).toEqual({
      code: 'SETTINGS_VERSION_CONFLICT',
      message: '设置已被其他页面修改，请刷新后重试',
    });
  });

  it('summarizes a ZodError instead of leaking its issues JSON to the screen', () => {
    const failure = z
      .strictObject({ limit: z.number().int().min(1), name: z.string() })
      .safeParse({ limit: 0, name: 1 });
    expect(failure.success).toBe(false);
    const error = toDesktopError(failure.error);
    expect(error.code).toBe(DESKTOP_ERROR_CODES.invalidInput);
    expect(error.message).toContain('参数「limit」不合法');
    // The user gets a sentence; the log keeps the field-level detail.
    expect(error.message).not.toContain('"code"');
    expect(error.details).toBeDefined();
  });

  it('falls back to an internal code for anything else', () => {
    expect(toDesktopError(new Error('boom'))).toEqual({
      code: DESKTOP_ERROR_CODES.internal,
      message: 'boom',
    });
    expect(toDesktopError('plain string')).toEqual({
      code: DESKTOP_ERROR_CODES.internal,
      message: 'plain string',
    });
    expect(toDesktopError(undefined)).toEqual({
      code: DESKTOP_ERROR_CODES.internal,
      message: '未知错误',
    });
  });

  it('never echoes an oversized message', () => {
    const parsed = DesktopEnvelopeSchema.safeParse({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'x'.repeat(5_000) },
    });
    expect(parsed.success).toBe(false);
  });
});

describe('desktop event channel', () => {
  it('is published on a dedicated channel rather than the payload-free change flag', () => {
    expect(DESKTOP_EVENT_CHANNEL).toBe('horae:event');
    expect(DESKTOP_EVENT_CHANNEL).not.toBe('horae:changed');
  });

  it('parses a settings notification carrying the new snapshot', () => {
    const event = DesktopEventSchema.parse({ type: 'settings.changed', payload: SNAPSHOT });
    expect(event).toEqual({ type: 'settings.changed', payload: SNAPSHOT });
  });

  it('rejects an unknown type so a typo cannot become a silent no-op', () => {
    expect(() =>
      DesktopEventSchema.parse({ type: 'settings.updated', payload: SNAPSHOT }),
    ).toThrow();
  });
});

describe('permission IPC arguments', () => {
  it('accepts a preset switch and rejects anything a strict object forbids', () => {
    const valid = { taskId: 'task-1', expectedRevision: 0, approval: 'never' as const };
    expect(DesktopCallSchema.safeParse({ method: 'setPermission', args: valid }).success).toBe(
      true,
    );
    expect(
      DesktopCallSchema.safeParse({ method: 'setPermission', args: { ...valid, confirmed: true } })
        .success,
    ).toBe(true);
    // A smuggled field must not reach the kernel: every branch is a strictObject.
    expect(
      DesktopCallSchema.safeParse({ method: 'setPermission', args: { ...valid, admin: true } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'setPermission', args: { expectedRevision: 0 } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'setPermission',
        args: { ...valid, sandbox: 'root' },
      }).success,
    ).toBe(false);
  });

  it('accepts reading the state and rejects an unknown method', () => {
    expect(
      DesktopCallSchema.safeParse({ method: 'getPermissionState', args: { taskId: 'task-1' } })
        .success,
    ).toBe(true);
    expect(DesktopCallSchema.safeParse({ method: 'setSandboxMode', args: {} }).success).toBe(false);
  });
});

describe('settings transport contracts', () => {
  it('accepts a patch with and without an optimistic revision', () => {
    expect(SettingsPatchInputSchema.parse({ patch: { appearance: {} } })).toEqual({
      patch: { appearance: {} },
    });
    expect(
      SettingsPatchInputSchema.parse({ patch: { appearance: {} }, expectedRevision: 2 }),
    ).toEqual({ patch: { appearance: {} }, expectedRevision: 2 });
    expect(() => SettingsPatchInputSchema.parse({ patch: {}, revision: 2 })).toThrow();
    expect(() => SettingsPatchInputSchema.parse({ patch: {}, expectedRevision: 0 })).toThrow();
  });

  it('carries the local keys a reset must clear', () => {
    const result = SettingsResetResultSchema.parse({
      snapshot: SNAPSHOT,
      clearLocalKeys: ['horae.appearance.v1'],
    });
    expect(result.clearLocalKeys).toEqual(['horae.appearance.v1']);
    expect(() => SettingsResetResultSchema.parse({ snapshot: SNAPSHOT })).toThrow();
  });
});
