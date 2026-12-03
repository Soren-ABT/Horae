import {
  ExperienceControlSchema,
  PublishHarnessPolicySchema,
  SelectHarnessPolicySchema,
  type RuntimeLearningView,
  type HarnessPolicyVersion,
} from '../../../contracts/src/runtime-learning.js';
import { MemoryControlSchema } from '../../../contracts/src/memory-control.js';

import { KernelClient, type TaskView } from '../../../kernel/src/index.js';

import { GetUserTaskInputSchema } from '../../../contracts/src/user-task.js';

import type { Identity, Applied } from '../endpoint-types.js';

export interface LearningPorts {
  maintainMemory: (taskId: string) => Promise<unknown>;
  client: Pick<KernelClient, 'request'>;
  changed: () => void;
}
async function handleGetRuntimeLearning(ports: LearningPorts, raw: unknown): Promise<unknown> {
  return ports.client.request<RuntimeLearningView>(
    'control.userRuntimeLearning',
    GetUserTaskInputSchema.parse(raw),
  );
}
async function handleReviewExperience(
  ports: LearningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const result = await ports.client.request<Applied<RuntimeLearningView>>(
    'control.userExperience',
    { ...identity!, input: ExperienceControlSchema.parse(raw) },
  );
  ports.changed();
  return result.result;
}
async function handleControlMemory(
  ports: LearningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = MemoryControlSchema.parse(raw);
  const result = await ports.client.request<Applied<RuntimeLearningView>>(
    'control.userMemoryControl',
    { ...identity!, input },
  );
  if (input.action.kind === 'READ_PROCEDURE' || input.action.kind === 'READ_SOURCE')
    return result.result;
  if (result.applied && input.action.kind === 'MAINTAIN') {
    await ports.maintainMemory(input.taskId);
  }
  ports.changed();
  return ports.client.request<RuntimeLearningView>('control.userRuntimeLearning', {
    taskId: input.taskId,
  });
}
async function handlePublishHarnessPolicy(
  ports: LearningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const result = await ports.client.request<Applied<HarnessPolicyVersion>>(
    'control.userPublishPolicy',
    { ...identity!, input: PublishHarnessPolicySchema.parse(raw) },
  );
  ports.changed();
  return result.result;
}
async function handleSelectHarnessPolicy(
  ports: LearningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const result = await ports.client.request<Applied<RuntimeLearningView>>(
    'control.userSelectPolicy',
    { ...identity!, input: SelectHarnessPolicySchema.parse(raw) },
  );
  ports.changed();
  return result.result;
}
async function handleSelectCandidate(
  ports: LearningPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const result = await ports.client.request<Applied<TaskView>>('control.userSelectCandidate', {
    ...identity!,
    input: raw,
  });
  ports.changed();
  return result.result;
}
export const LearningEndpoints = {
  'desktop.getRuntimeLearning': handleGetRuntimeLearning,
  'desktop.reviewExperience': handleReviewExperience,
  'desktop.controlMemory': handleControlMemory,
  'desktop.publishHarnessPolicy': handlePublishHarnessPolicy,
  'desktop.selectHarnessPolicy': handleSelectHarnessPolicy,
  'desktop.selectCandidate': handleSelectCandidate,
};
