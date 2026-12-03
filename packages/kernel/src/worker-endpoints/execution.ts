import { Engine } from '../engine.js';

export interface ExecutionRequestsPorts {
  engine: Pick<
    Engine,
    | 'executionEnvironmentRegister'
    | 'programTool'
    | 'programActive'
    | 'executionPending'
    | 'executionClaim'
    | 'executionObserve'
    | 'userExecutions'
  >;
}

export const ExecutionRequests = {
  'execution.environmentRegister': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.executionEnvironmentRegister(payload),
  'execution.programTool': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.programTool(payload),
  'execution.programActive': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.programActive(payload),
  'execution.pending': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.executionPending(payload),
  'execution.claimAction': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.executionClaim(payload),
  'execution.observe': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.executionObserve(payload),
  'control.userExecutions': async (ports: ExecutionRequestsPorts, payload?: unknown) =>
    ports.engine.userExecutions(payload),
};
