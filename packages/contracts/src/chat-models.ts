import type { ModelResourceCatalog, ResourcePreferences } from './model-resources.js';
import { resourceRoleIssue } from './resource-eligibility.js';

/** Models the user can explicitly call from an ordinary chat, including older unassigned entries. */
export function chatModels(catalog: ModelResourceCatalog) {
  const connections = new Map(catalog.connections.map((api) => [api.id, api]));
  return catalog.models.flatMap((model) => {
    const api = connections.get(model.apiConnectionId);
    return api && !resourceRoleIssue('CHAT', model, api) ? [{ model, api }] : [];
  });
}

/** A direct choice is scoped to the root chat. Explicit role policies still govern delegation. */
export function directChatModel(catalog: ModelResourceCatalog, prefs: ResourcePreferences) {
  if (prefs.strategy !== 'SINGLE') return undefined;
  const pool = catalog.pools.find((item) => item.role === prefs.executorPool);
  const models = chatModels(catalog);
  if (prefs.pinnedModelEntryId) {
    if (pool?.members.some((m) => m.modelEntryId === prefs.pinnedModelEntryId)) return undefined;
    return models.find(({ model }) => model.id === prefs.pinnedModelEntryId)?.model;
  }
  if (!pool?.members.length && !pool?.revision && models.length === 1) return models[0]!.model;
  return undefined;
}
