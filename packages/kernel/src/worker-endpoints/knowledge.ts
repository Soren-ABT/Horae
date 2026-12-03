import { ArtifactStore } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { KnowledgeAuthority } from '../knowledge-state.js';
import { canonicalJson } from '../../../contracts/src/index.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';

export interface KnowledgeRequestsPorts {
  store: Store;
  artifacts: ArtifactStore;
  owner: { id: string; epoch: number };
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
  engine: Pick<Engine, 'knowledgeGet' | 'knowledgeList' | 'knowledgeRegister'>;
}

async function handleKnowledgeRegister(
  ports: KnowledgeRequestsPorts,
  raw?: unknown,
): Promise<unknown> {
  let result: unknown;
  canonicalJson(raw);
  const payload = raw as {
    id: string;
    hash: string;
    input: { summary: unknown; catalog: unknown };
  };
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(payload);
    if (previous.found) return { result: previous.result, applied: false };
    const value = ports.engine.knowledgeRegister(payload.input),
      identity = controlIdentity(payload);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}
export const KnowledgeRequests = {
  'control.knowledgeLibrary': async (ports: KnowledgeRequestsPorts, payload?: unknown) =>
    new KnowledgeAuthority(ports.store, ports.artifacts).library(payload),
  'control.knowledgeGet': async (ports: KnowledgeRequestsPorts, payload?: unknown) =>
    ports.engine.knowledgeGet(payload),
  'control.knowledgeList': async (ports: KnowledgeRequestsPorts, payload?: unknown) =>
    ports.engine.knowledgeList(payload),
  'control.knowledgeRegister': handleKnowledgeRegister,
};
