/**
 * Wire-level channel names, with no schema dependency.
 *
 * This module must stay free of `zod` and every other runtime import. The
 * sandboxed preload bundle only resolves `electron` and Node builtins, so pulling
 * in a module that imports `zod` makes the whole preload script fail to load —
 * `window.horae` then disappears and every renderer call dies with
 * "Cannot read properties of undefined". That is exactly what happened when the
 * event channel was first added, and it is invisible to unit tests because they
 * run in Node, where `zod` resolves fine.
 */
export const HORAE_INVOKE_CHANNEL = 'horae:invoke';
export const HORAE_CHANGED_CHANNEL = 'horae:changed';
export const HORAE_EVENT_CHANNEL = 'horae:event';
