export * from './user-context-types.js';
export type {
  UserReasoningContext,
  UserReasoningExecutionContext,
  UserReasoningHandoffContext,
  UserReasoningAutoAdvisoryContext,
} from './context-source-schema.js';
export {
  projectToolContextSchema,
  workspaceToolContextSchema,
  userToolContextSchema,
} from './context-tool-schema.js';
import type { UserContextSource, UserContextPackage } from './user-context-types.js';
import { prepareContext } from './context-materials.js';
import { prepareContextHistory } from './context-history.js';
import { allocateContext } from './context-budget.js';
import { renderContext } from './context-render.js';
import { buildContextManifest } from './context-manifest.js';

/** Deterministic projection only. Caller authenticates task ownership and artifact bytes. */
export function buildUserContext(
  source: UserContextSource,
  selectedAgentMd?: UserContextSource['agentMd'],
): UserContextPackage {
  const material = prepareContext(source, selectedAgentMd);
  const history = prepareContextHistory(material);
  const allocation = allocateContext(material, history, () => renderContext(material, history));
  return {
    prompt: allocation.prompt,
    manifest: buildContextManifest(material, history, allocation),
  };
}
