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
import { HoraeError } from '../../contracts/src/index.js';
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
  try {
    return compile(false);
  } catch (error) {
    // Rebuild from the original source. Allocation may have paged history,
    // shortened directories or removed optional material during its first pass.
    if (
      !(error instanceof HoraeError) ||
      error.code !== 'CONTEXT_LIMIT' ||
      source.adaptiveHistory !== 'text' ||
      source.toolSurface ||
      source.reasoning ||
      source.cluster ||
      source.coordination ||
      !source.maxBytes
    )
      throw error;
    return compile(true);
  }
  function compile(compactText: boolean) {
    const material = prepareContext(source, selectedAgentMd, compactText);
    const history = prepareContextHistory(material);
    const allocation = allocateContext(material, history, () => renderContext(material, history));
    return {
      prompt: allocation.prompt,
      manifest: buildContextManifest(material, history, allocation),
    };
  }
}
