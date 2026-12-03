import { isAbsolute } from 'node:path';
import { Engine } from '../engine.js';
import { HoraeError, canonicalJson } from '../../../contracts/src/index.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';

export interface WorkspaceRequestsPorts {
  store: Store;
  owner: { id: string; epoch: number };
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
  engine: Pick<
    Engine,
    | 'userListChangeSets'
    | 'userRevisionFile'
    | 'userStorageBreakdown'
    | 'userListActivity'
    | 'projectList'
    | 'projectGet'
    | 'queryProjectFileNames'
    | 'userWorkspaceGet'
    | 'userWorkspaceFile'
    | 'projectRegister'
  >;
}

async function handleProjectRegister(
  ports: WorkspaceRequestsPorts,
  raw?: unknown,
): Promise<unknown> {
  let result: unknown;
  canonicalJson(raw);
  const payload = raw as {
    id: string;
    hash: string;
    input: { summary: unknown; sourceRoot: string };
  };
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(payload);
    if (previous.found) return { result: previous.result, applied: false };
    if (
      typeof payload.input.sourceRoot !== 'string' ||
      payload.input.sourceRoot.length > 4096 ||
      !isAbsolute(payload.input.sourceRoot)
    )
      throw new HoraeError(
        'INVALID_PROJECT_SOURCE',
        'Native project source must be an absolute local path',
      );
    const value = ports.engine.projectRegister(payload.input.summary);
    ports.store.putRecord('project-source', value.id, { sourceRoot: payload.input.sourceRoot });
    const identity = controlIdentity(payload);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}
export const WorkspaceRequests = {
  'control.changeSets': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userListChangeSets(payload),
  'control.revisionFile': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userRevisionFile(payload),
  'control.storageBreakdown': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userStorageBreakdown(payload),
  'control.activity': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userListActivity(payload),
  'control.projectList': async (ports: WorkspaceRequestsPorts) => ports.engine.projectList(),
  'control.projectGet': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.projectGet(payload),
  'control.queryProjectFileNames': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.queryProjectFileNames(payload),
  'control.userWorkspaceGet': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userWorkspaceGet(payload),
  'control.userWorkspaceFile': async (ports: WorkspaceRequestsPorts, payload?: unknown) =>
    ports.engine.userWorkspaceFile(payload),
  'control.projectRegister': handleProjectRegister,
};
