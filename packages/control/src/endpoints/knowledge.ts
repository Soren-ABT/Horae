import { z } from 'zod';
import { KernelClient, type TaskView } from '../../../kernel/src/index.js';
import { importKnowledgeCollection, probeKnowledgeService } from '../../../knowledge/src/index.js';
import { KnowledgeSummarySchema, type KnowledgeSummary } from '../../../contracts/src/knowledge.js';
import {
  BindUserKnowledgeInputSchema,
  RevokeUserKnowledgeInputSchema,
  GetKnowledgeCollectionInputSchema,
} from '../../../contracts/src/user-knowledge.js';
import { ListKnowledgeCollectionsInputSchema } from '../../../contracts/src/user-knowledge.js';
import type { Identity, Applied, Receipt } from '../endpoint-types.js';
export interface KnowledgePorts {
  client: Pick<KernelClient, 'request'>;
  knowledgeImports: Map<string, { hash: string; work: Promise<KnowledgeSummary> }>;
  dataDir: string;
  running: () => void;
  changed: () => void;
  receipt: (identity: Identity) => Promise<Receipt>;
  abortCommitted: (method: 'desktop.cancelTask' | 'desktop.reviseTask', view: TaskView) => void;
}
async function handleListKnowledgeCollections(
  ports: KnowledgePorts,
  raw: unknown,
): Promise<unknown> {
  return ports.client.request(
    'control.knowledgeList',
    ListKnowledgeCollectionsInputSchema.parse(raw),
  );
}
async function handleImportKnowledgeCollection(
  ports: KnowledgePorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = z
    .strictObject({
      rootPath: z.string().min(3).max(32768),
      label: z.string().trim().min(1).max(256),
    })
    .parse(raw);
  const existing = ports.knowledgeImports.get(identity!.id);
  if (existing) {
    if (existing.hash !== identity!.hash) throw new Error('CONTROL_ID_CONFLICT');
    return existing.work;
  }
  const work = (async () => {
    const summary = await importKnowledgeCollection(ports.dataDir, input.rootPath, input.label);
    const catalog = await probeKnowledgeService(ports.dataDir, summary.generationHash);
    ports.running();
    const result = await ports.client.request<Applied<KnowledgeSummary>>(
      'control.knowledgeRegister',
      { ...identity!, input: { summary, catalog } },
    );
    ports.changed();
    return KnowledgeSummarySchema.parse(result.result);
  })().finally(() => ports.knowledgeImports.delete(identity!.id));
  ports.knowledgeImports.set(identity!.id, { hash: identity!.hash, work });
  return work;
}
async function handleKnowledgeCollection(ports: KnowledgePorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.knowledgeGet', GetKnowledgeCollectionInputSchema.parse(raw));
}
async function handleBindUserKnowledge(
  ports: KnowledgePorts,
  method: 'desktop.bindUserKnowledge' | 'desktop.revokeUserKnowledge',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.bindUserKnowledge'
      ? BindUserKnowledgeInputSchema.parse(raw)
      : RevokeUserKnowledgeInputSchema.parse(raw);
  let view: TaskView;
  try {
    const result = await ports.client.request<Applied<TaskView>>(
      method === 'desktop.bindUserKnowledge'
        ? 'control.userBindKnowledge'
        : 'control.userRevokeKnowledge',
      { ...identity!, input },
    );
    view = result.result;
  } catch (error) {
    const previous = await ports.receipt(identity!).catch(() => ({
      found: false as const,
    }));
    if (!previous.found) throw error;
    view = previous.result as TaskView;
  }
  ports.abortCommitted('desktop.reviseTask', view);
  ports.changed();
  return view;
}
export const KnowledgeEndpoints = {
  'desktop.listKnowledgeCollections': handleListKnowledgeCollections,
  'desktop.importKnowledgeCollection': handleImportKnowledgeCollection,
  'desktop.knowledgeCollection': handleKnowledgeCollection,
  'desktop.bindUserKnowledge': (
    ports: KnowledgePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleBindUserKnowledge(ports, 'desktop.bindUserKnowledge', raw, identity),
  'desktop.revokeUserKnowledge': (
    ports: KnowledgePorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleBindUserKnowledge(ports, 'desktop.revokeUserKnowledge', raw, identity),
};
