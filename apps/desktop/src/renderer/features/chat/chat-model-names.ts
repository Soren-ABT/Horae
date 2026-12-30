import type { ModelResourceCatalog } from '../../../../../../packages/contracts/src/model-resources.js';

type ModelReference = {
  label: string;
  apiConnectionId: string;
  id?: string;
  modelEntryId?: string;
};

function groups<T>(items: T[], key: (item: T) => string) {
  const indexed = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const rows = indexed.get(id);
    if (rows) rows.push(item);
    else indexed.set(id, [item]);
  }
  return indexed;
}

/** Resolve names before filtering. Duplicate aliases must stay distinguishable
 * when a search hides the other provider or a role shows only part of the catalog. */
function buildNames(catalog: ModelResourceCatalog) {
  const providers = new Map<string, string>();
  for (const entries of groups(catalog.connections, (api) => api.label).values()) {
    entries.forEach((api, index) =>
      providers.set(api.id, entries.length > 1 ? `${api.label} #${index + 1}` : api.label),
    );
  }
  const details = new Map<string, string>();
  const repeated = new Set<string>();
  const shared = new Set<string>();
  const models = catalog.models.filter(
    (entry) => entry.enabled && entry.capabilities.structuredText,
  );
  for (const [label, aliases] of groups(models, (model) => model.label)) {
    if (aliases.length < 2) continue;
    const sources = groups(aliases, (model) => model.apiConnectionId);
    if (sources.size > 1) shared.add(label);
    for (const source of sources.values()) {
      for (const [id, entries] of groups(source, (model) => model.model)) {
        entries.forEach((entry, index) => {
          if (source.length > 1) repeated.add(entry.id);
          const detail = [id !== label && id, entries.length > 1 && `#${index + 1}`]
            .filter(Boolean)
            .join(' ');
          if (detail) details.set(entry.id, detail);
        });
      }
    }
  }
  return {
    providers,
    details,
    repeated,
    label(model: ModelReference) {
      const id = model.id ?? model.modelEntryId ?? '';
      const detail = repeated.has(id) && details.get(id);
      const provider = shared.has(model.label) && providers.get(model.apiConnectionId);
      return [model.label, detail, provider].filter(Boolean).join(' · ');
    },
  };
}

// Catalog snapshots are replaced on resource writes. Streaming updates reuse the same snapshot.
const names = new WeakMap<ModelResourceCatalog, ReturnType<typeof buildNames>>();
export function chatModelNames(catalog: ModelResourceCatalog) {
  let value = names.get(catalog);
  if (!value) {
    value = buildNames(catalog);
    names.set(catalog, value);
  }
  return value;
}
