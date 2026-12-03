import { Engine } from '../engine.js';
import { IdentifierSchema, RevisionSchema } from '../../../contracts/src/index.js';
import type { ApprovalReviews } from '../approval-review.js';
import type { AutomaticApprovalReviews } from '../automatic-approval-reviews.js';

import type { WorkerMessage } from '../worker-endpoint-types.js';

export interface RuntimeRequestsPorts {
  engine: Pick<Engine, 'runtimeControl' | 'userGet' | 'runtimeError'>;
  approvalReviews: Pick<ApprovalReviews, 'start' | 'get'>;
  automaticReviews: Pick<AutomaticApprovalReviews, 'policy' | 'configure' | 'enabled' | 'tick'>;
  workspaceLanguageSource: (input: unknown) => unknown;
}
type RuntimeSwitch_architectureKind =
  | 'runtime.switch_architecture'
  | 'runtime.cancel_architecture_switch'
  | 'runtime.start'
  | 'runtime.pause'
  | 'runtime.resume'
  | 'runtime.cancel';
async function handleRuntimeSwitch_architecture(
  ports: RuntimeRequestsPorts,
  message: WorkerMessage<RuntimeSwitch_architectureKind>,
): Promise<unknown> {
  let result: unknown;
  result = ports.engine.runtimeControl({
    ...(message.payload as Record<string, unknown>),
    action: message.kind.slice('runtime.'.length),
  });
  return result;
}

async function handleRuntimeError(ports: RuntimeRequestsPorts, raw?: unknown): Promise<unknown> {
  let result: unknown;
  const payload = raw as {
    taskId: string;
    expectedInputVersion?: number;
    expectedContractVersion?: number;
  };
  result = ports.engine.runtimeError(IdentifierSchema.parse(payload.taskId), {
    ...(payload.expectedInputVersion === undefined
      ? {}
      : { expectedInputVersion: RevisionSchema.parse(payload.expectedInputVersion) }),
    ...(payload.expectedContractVersion === undefined
      ? {}
      : { expectedContractVersion: RevisionSchema.parse(payload.expectedContractVersion) }),
  });
  return result;
}
export const RuntimeRequests = {
  'control.approvalReviewStart': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.approvalReviews.start(payload),
  'control.approvalReviewGet': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.approvalReviews.get(payload),
  'control.approvalReviewerPolicy': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.automaticReviews.policy(payload),
  'control.approvalReviewerConfigure': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.automaticReviews.configure(payload),
  'control.approvalReviewerEnabled': (ports: RuntimeRequestsPorts) =>
    ports.automaticReviews.enabled(),
  'control.approvalReviewerTick': (ports: RuntimeRequestsPorts) => ports.automaticReviews.tick(),
  'control.workspaceLanguageSource': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.workspaceLanguageSource(payload),
  'runtime.switch_architecture': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, { kind: 'runtime.switch_architecture', payload }),
  'runtime.cancel_architecture_switch': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, {
      kind: 'runtime.cancel_architecture_switch',
      payload,
    }),
  'runtime.start': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, { kind: 'runtime.start', payload }),
  'runtime.pause': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, { kind: 'runtime.pause', payload }),
  'runtime.resume': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, { kind: 'runtime.resume', payload }),
  'runtime.cancel': (ports: RuntimeRequestsPorts, payload?: unknown) =>
    handleRuntimeSwitch_architecture(ports, { kind: 'runtime.cancel', payload }),
  'runtime.status': async (ports: RuntimeRequestsPorts, payload?: unknown) =>
    ports.engine.userGet(payload),
  'runtime.error': handleRuntimeError,
};
