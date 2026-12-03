import { z } from 'zod';

/**
 * Every value that crosses `horae:invoke` is this envelope.
 *
 * Why a returned envelope instead of letting the handler throw:
 *
 * - Electron's `ipcMain.handle` → `ipcRenderer.invoke` rejection carries only a
 *   message string. `HoraeError.code` and any structured detail were destroyed
 *   at the boundary, so the renderer could not distinguish "retry after refresh"
 *   from "you are not allowed to do this".
 * - A `ZodError` thrown in main reached the page as its raw issues JSON, which
 *   then got rendered to the user as the error text.
 *
 * Returning the failure as data keeps both, and it lets the main process format
 * a message that a person can read. The envelope is a closed union, so a handler
 * that forgets to wrap its result fails the parse in `main` instead of leaking a
 * half-shaped value to the renderer.
 *
 * The preload forwards the envelope through contextBridge. The renderer creates
 * the Error in the caller's realm so its code and details survive both boundaries.
 */

/** Errors that the main process raises before a method specific code exists. */
export const DESKTOP_ERROR_CODES = Object.freeze({
  /** The request did not match `DesktopCallSchema`, or a domain schema rejected it. */
  invalidInput: 'INVALID_INPUT',
  /** The sender frame was not the trusted first-party document. */
  untrustedSender: 'UNTRUSTED_SENDER',
  /** The handler threw something with a machinery code; see `code` on the details. */
  internal: 'INTERNAL_ERROR',
} as const);

export const DesktopErrorSchema = z.strictObject({
  /** `SCREAMING_SNAKE_CASE`, matching the kernel's `HoraeError.code` vocabulary. */
  code: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Z][A-Z0-9_]*$/),
  /** Human-readable, already formatted. This is the only part guaranteed to survive IPC. */
  message: z.string().min(1).max(4_096),
  /** Field-level context, e.g. the offending key or the failing schema path. */
  details: z.unknown().optional(),
});

export const DesktopEnvelopeSchema = z.union([
  z.strictObject({ ok: z.literal(true), data: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: DesktopErrorSchema }),
]);

export type DesktopErrorPayload = z.infer<typeof DesktopErrorSchema>;
export type DesktopEnvelope = z.infer<typeof DesktopEnvelopeSchema>;

/** Structured rejection from the renderer's desktop API. */
export interface DesktopInvokeError extends Error {
  code?: string;
  details?: unknown;
}

/**
 * Turn anything a handler threw into the envelope payload.
 *
 * Kept in contracts so `main` and the tests format errors identically; this is
 * the only place that decides what a user is allowed to read.
 */
export function toDesktopError(error: unknown): DesktopErrorPayload {
  if (error && typeof error === 'object') {
    const candidate = error as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      details?: unknown;
      issues?: unknown;
    };
    if (candidate.name === 'ZodError' || Array.isArray(candidate.issues)) {
      // Never hand a page the raw issues array: summarize the first problem and
      // keep the rest as structured detail for a log, not for the screen.
      const issues = Array.isArray(candidate.issues)
        ? (candidate.issues as { path?: unknown[]; message?: string; code?: string }[])
        : [];
      const first = issues[0];
      const path = Array.isArray(first?.path) ? first.path.join('.') : '';
      const reason = typeof first?.message === 'string' ? first.message : '参数不合法';
      return {
        code: DESKTOP_ERROR_CODES.invalidInput,
        message: path === '' ? reason : `参数「${path}」不合法：${reason}`,
        details: { issues: issues.slice(0, 8) },
      };
    }
    if (typeof candidate.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(candidate.code)) {
      return {
        code: candidate.code,
        message:
          typeof candidate.message === 'string' && candidate.message !== ''
            ? candidate.message
            : candidate.code,
        ...(candidate.details === undefined ? {} : { details: candidate.details }),
      };
    }
    if (typeof candidate.message === 'string' && candidate.message !== '')
      return { code: DESKTOP_ERROR_CODES.internal, message: candidate.message };
  }
  return {
    code: DESKTOP_ERROR_CODES.internal,
    message: typeof error === 'string' && error !== '' ? error : '未知错误',
  };
}
