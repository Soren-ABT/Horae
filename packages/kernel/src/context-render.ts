import { smallWindowReply } from './context-text-tools.js';
import { TOOL_SURFACE_PROTOCOL } from '../../contracts/src/tool-surface.js';
import { GLOBAL_MEMORY_USAGE } from '../../contracts/src/global-memory.js';
import { canonicalJson } from '../../contracts/src/index.js';
import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';
import {
  reasoningPayload,
  historyDirectories,
  toolEvidencePayload,
  messageEvidencePayload,
} from './context-evidence-projection.js';
import {
  resourceReferences,
  memoryProtocols,
  knowledgeReferences,
  nativeToolProtocols,
} from './context-protocol-projection.js';

/** Canonical encoding preserves packet bytes regardless of the projection helper boundaries. */
export function renderContext(material: ContextMaterial, history: ContextHistory): string {
  const { input, projectInstructions, template } = material;
  const payload = {
    version: 1,
    taskId: input.taskId,
    turnId: input.turnId,
    turnOrdinal: input.turnOrdinal,
    mode: input.mode,
    inputVersion: input.inputVersion,
    contractVersion: input.contractVersion,
    rootAuthority: input.root,
    ...(input.personalMemory
      ? {
          personalMemory: {
            ...input.personalMemory,
            usage: GLOBAL_MEMORY_USAGE,
          },
        }
      : {}),
    ...(input.sessionGoal ? { sessionGoal: input.sessionGoal } : {}),
    ...(input.taskPlan ? { taskPlan: input.taskPlan } : {}),
    ...(input.deliveryProgress ? { deliveryProgress: input.deliveryProgress } : {}),
    ...(input.requestedRead ? { requestedRead: input.requestedRead } : {}),
    projectInstructions,
    ...(material.agentMd ? { agentMd: material.agentMd } : {}),
    ...(input.skillCatalog ? { skillCatalog: input.skillCatalog } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...reasoningPayload(material),
    ...historyDirectories(material, history),
    ...resourceReferences(material),
    ...memoryProtocols(material),
    ...knowledgeReferences(material),
    ...nativeToolProtocols(material),
    ...toolEvidencePayload(material, history),
    ...messageEvidencePayload(material, history),
  };
  const goal = input.sessionGoal
    ? '\nAdvance sessionGoal alongside the root authority. An intermediate delivery does not finish the goal. After verifying the full objective, add goalProgress {goalId:sessionGoal.id, revision:sessionGoal.revision, state:"COMPLETE", reason:"public evidence"} to a candidate. To stop for required input, report state:"BLOCKED" with a specific reason in a needs_input proposal.'
    : '';
  const reply = material.compactText
    ? smallWindowReply(material, payload)
    : input.toolSurface
      ? TOOL_SURFACE_PROTOCOL
      : 'return only the proposal JSON.';
  return `${template.text}${goal}\nBEGIN_TASK_PACKET\n${canonicalJson(payload)}\nEND_TASK_PACKET\nFollow the root authority and active user supplements; ${reply}`;
}
