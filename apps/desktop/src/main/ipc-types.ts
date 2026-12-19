import type { z } from 'zod';
import type { createDesktopController } from '../../../../packages/control/src/index.js';
import type { DesktopCallSchema } from '../shared/security.js';
import type { DesktopApi } from '../shared/types.js';
export type DesktopCall = z.infer<typeof DesktopCallSchema>;
export type DesktopController = Awaited<ReturnType<typeof createDesktopController>>;
// A few schema variants intentionally share an enum of methods and one args shape.
// Distribute over schema variants, then narrow their enum by the requested table key.
export type MainCall<M extends DesktopCall['method']> = DesktopCall extends infer C
  ? C extends { method: infer K }
    ? M extends K
      ? C & { method: M }
      : never
    : never
  : never;
type MainMethodAliases = {
  prepareDroppedAttachments: 'prepareAttachments';
  hostExecCancel: 'cancelHostExec';
  userSchedule: 'getUserSchedule';
  userCreateSchedule: 'createUserSchedule';
  userCancelSchedule: 'cancelUserSchedule';
};
type MainApiMethod<M extends DesktopCall['method']> = M extends keyof MainMethodAliases
  ? MainMethodAliases[M]
  : M;
export type MainReply<M extends DesktopCall['method']> =
  MainApiMethod<M> extends keyof DesktopApi
    ? DesktopApi[MainApiMethod<M>] extends (...args: never[]) => infer R
      ? Awaited<R>
      : never
    : never;
export type MainHandlers<K extends DesktopCall['method'] = DesktopCall['method']> = {
  [M in K]: (call: MainCall<M>) => MainReply<M> | Promise<MainReply<M>>;
};
export function invokeMainHandler<K extends DesktopCall['method']>(
  handlers: MainHandlers,
  call: Extract<DesktopCall, { method: K }>,
): unknown | Promise<unknown> {
  // The mapped table is exhaustive; this assertion preserves its key/argument correlation.
  return (handlers[call.method] as (input: typeof call) => unknown | Promise<unknown>)(call);
}
