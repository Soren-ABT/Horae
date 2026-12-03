import { Engine } from '../engine.js';

export interface ReasoningRequestsPorts {
  engine: Pick<
    Engine,
    | 'userReasoningGet'
    | 'userReasoningList'
    | 'userReasoningHistory'
    | 'userReasoningPolicyGet'
    | 'userReasoningTriggers'
  >;
}

export const ReasoningRequests = {
  'control.userReasoningHistory': async (ports: ReasoningRequestsPorts, payload?: unknown) =>
    ports.engine.userReasoningHistory(payload),
  'control.userReasoningGet': async (ports: ReasoningRequestsPorts, payload?: unknown) =>
    ports.engine.userReasoningGet(payload),
  'control.userReasoningList': async (ports: ReasoningRequestsPorts, payload?: unknown) =>
    ports.engine.userReasoningList(payload),
  'control.userReasoningPolicyGet': async (ports: ReasoningRequestsPorts, payload?: unknown) =>
    ports.engine.userReasoningPolicyGet(payload),
  'control.userReasoningTriggers': async (ports: ReasoningRequestsPorts, payload?: unknown) =>
    ports.engine.userReasoningTriggers(payload),
};
