import { Engine } from '../engine.js';

import { UserOpenRefusalSchema } from '../../../contracts/src/user-open.js';
import { HoraeError, canonicalJson } from '../../../contracts/src/index.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';
import {
  controlMutationKinds,
  type ControlMutationInput,
  type ControlMutationKind,
} from '../worker-mutation-types.js';
export interface ControlMutationsRequestsPorts {
  store: Store;
  owner: { id: string; epoch: number };
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
  applyControlMutation: (kind: ControlMutationKind, input: ControlMutationInput) => unknown;
  engine: Pick<Engine, 'userApprovalDecide' | 'userApprovalList' | 'userSubmissionGet'>;
}
async function applyWithReceipt(
  ports: ControlMutationsRequestsPorts,
  kind: ControlMutationKind,
  payload: unknown,
): Promise<unknown> {
  canonicalJson(payload);
  const input = payload as ControlMutationInput;
  const result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(input);
    if (previous.found) {
      if (kind === 'control.userApprovalDecide')
        return { result: ports.engine.userApprovalDecide(input.input), applied: false };
      if (kind === 'control.userApprovalConfigure')
        return {
          result: ports.engine.userApprovalList({
            taskId: (input.input as { taskId: string }).taskId,
          }).policy,
          applied: false,
        };
      if (kind === 'control.userSubmit') {
        const parsed = input.input as { taskId: unknown; submissionId: unknown };
        const current = ports.engine.userSubmissionGet(parsed);
        if (!current)
          throw new HoraeError(
            'SUBMISSION_NOT_FOUND',
            'A committed submission has no durable inbox record',
          );
        return { result: current, applied: false };
      }
      return { result: previous.result, applied: false };
    }

    const value = ports.applyControlMutation(kind, input);
    const identity = controlIdentity(input);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  if (kind === 'control.userOpen') {
    const refusal = UserOpenRefusalSchema.safeParse(result.result);
    if (refusal.success)
      throw new HoraeError(
        refusal.data.code,
        'The original first-send request was durably refused before creating a task.',
      );
  }
  return result;
}
export const ControlMutationsRequests = Object.fromEntries(
  controlMutationKinds.map((kind) => [
    kind,
    (ports: ControlMutationsRequestsPorts, payload?: unknown) =>
      applyWithReceipt(ports, kind, payload),
  ]),
) as Record<
  ControlMutationKind,
  (ports: ControlMutationsRequestsPorts, payload?: unknown) => Promise<unknown>
>;
