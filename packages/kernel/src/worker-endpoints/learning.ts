import { ArtifactStore } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { MemoryPolicyEvolutionAuthority } from '../memory-policy-evolution.js';
import type { Store } from '../../../storage/src/index.js';

export interface LearningRequestsPorts {
  store: Store;
  artifacts: ArtifactStore;
  engine: Pick<Engine, 'memoryMaintenanceNext' | 'userRuntimeLearning'>;
}

async function handleMemoryMaintenanceError(
  ports: LearningRequestsPorts,
  raw?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = raw as { taskId: string; message: string };
  ports.store.appendEvent({
    taskId: input.taskId,
    type: 'MemoryMaintenanceFailed',
    payload: { message: input.message.slice(0, 512) },
  });
  result = true;
  return result;
}

async function handleMemoryPolicyPropose(
  ports: LearningRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as {
    baseHash: string;
    stage: Parameters<MemoryPolicyEvolutionAuthority['propose']>[1];
    patch: Record<string, unknown>;
  };
  result = new MemoryPolicyEvolutionAuthority(ports.store, ports.artifacts).propose(
    input.baseHash,
    input.stage,
    input.patch,
  );
  return result;
}

async function handleMemoryPolicyFromProgram(
  ports: LearningRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as {
    baseHash: string;
    stage: Parameters<MemoryPolicyEvolutionAuthority['propose']>[1];
    taskId: string;
    requestId: string;
  };
  result = new MemoryPolicyEvolutionAuthority(ports.store, ports.artifacts).fromProgram(
    input.baseHash,
    input.stage,
    input.taskId,
    input.requestId,
  );
  return result;
}

async function handleMemoryPolicyProfileDevelopment(
  ports: LearningRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { experimentId: string; policyHash: string };
  result = new MemoryPolicyEvolutionAuthority(ports.store, ports.artifacts).profileDevelopment(
    input.experimentId,
    input.policyHash,
  );
  return result;
}

async function handleMemoryPolicyFuse(
  ports: LearningRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { baseHash: string; candidateHashes: string[] };
  result = new MemoryPolicyEvolutionAuthority(ports.store, ports.artifacts).fuse(
    input.baseHash,
    input.candidateHashes,
  );
  return result;
}

export const LearningRequests = {
  'memory.maintenanceNext': async (ports: LearningRequestsPorts, payload?: unknown) =>
    ports.engine.memoryMaintenanceNext(payload),
  'memory.maintenanceError': handleMemoryMaintenanceError,
  'memoryPolicy.propose': handleMemoryPolicyPropose,
  'memoryPolicy.fromProgram': handleMemoryPolicyFromProgram,
  'memoryPolicy.archive': async (ports: LearningRequestsPorts, payload?: unknown) =>
    new MemoryPolicyEvolutionAuthority(ports.store, ports.artifacts).archive(String(payload)),
  'memoryPolicy.profileDevelopment': handleMemoryPolicyProfileDevelopment,
  'memoryPolicy.fuse': handleMemoryPolicyFuse,
  'control.userRuntimeLearning': async (ports: LearningRequestsPorts, payload?: unknown) =>
    ports.engine.userRuntimeLearning(payload),
};
