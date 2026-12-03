import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  LocationCommandSchema,
  LocationConfigSchema,
  type LocationRecord,
  type NamedExecutionEnvironment,
} from '../../contracts/src/execution-location.js';
import { Id, Revision } from '../../contracts/src/user-task-shared.js';
import type { Store } from '../../storage/src/store.js';
import {
  ProjectSnapshotSummarySchema,
  type ProjectSnapshotSummary,
} from '../../contracts/src/project.js';
import type { RemoteSnapshot } from '../../contracts/src/execution-location.js';
import type { NavigationAuthority } from './navigation-state.js';
import { controlIdentity, controlReceipt } from './worker-control-receipts.js';

const routeId = LocationConfigSchema.shape.id;
const command = z.union([
  LocationCommandSchema,
  z.strictObject({
    action: z.literal('store'),
    config: LocationConfigSchema,
    expectedRevision: Revision.nullable(),
    credentialRef: Id.nullable(),
  }),
  z.strictObject({
    action: z.literal('resolve'),
    id: routeId,
    revision: Revision,
    historical: z.boolean().default(false),
  }),
]);
const currentKind = 'execution-location';
const revisionKind = 'execution-location-revision';
const fail = (code: string): never => {
  throw new HoraeError(code, code);
};
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const versionKey = (id: string, revision: number) => digest([id, revision]);
const reserved = new Set([
  'current',
  'node24-bookworm-offline',
  'node-offline-artifacts-v2',
  'python-offline-artifacts-v1',
]);
const importSnapshot = z.strictObject({
  locationId: routeId,
  locationRevision: Revision,
  requestId: Id,
  capture: z
    .strictObject({
      summary: ProjectSnapshotSummarySchema,
      remoteTreeHash: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .optional(),
});

export function locationIsActive(
  store: Pick<Store, 'getRecord'>,
  environment: NamedExecutionEnvironment,
): boolean {
  const current = store.getRecord<LocationRecord>(currentKind, environment.id);
  return (
    !!current?.active &&
    current.revision === environment.revision &&
    current.configHash === environment.configHash &&
    current.backend.kind === environment.backend
  );
}

const view = ({ credentialRef: _credential, ...rest }: LocationRecord) => rest;

export class ExecutionLocationState {
  constructor(
    private readonly store: Store,
    private readonly write: <T>(operation: () => T) => T,
    private readonly register: (summary: unknown) => ProjectSnapshotSummary,
    private readonly navigation: Pick<NavigationAuthority, 'projectCreate'>,
  ) {}

  snapshot(raw: unknown): RemoteSnapshot | null {
    const { locationId, locationRevision, requestId, capture } = importSnapshot.parse(raw);
    const identity = {
      id: 'remote-snapshot-' + digest(requestId),
      hash: digest([locationId, locationRevision, requestId]),
    };
    if (!capture) {
      const receipt = controlReceipt(this.store, identity);
      return receipt.found ? (receipt.result as RemoteSnapshot) : null;
    }
    return this.write(() => {
      const receipt = controlReceipt(this.store, identity);
      if (receipt.found) return receipt.result as RemoteSnapshot;
      const record = this.resolve(locationId, locationRevision, false);
      if (record.backend.kind !== 'ssh' && record.backend.kind !== 'wsl')
        return fail('REMOTE_WORKSPACE_UNAVAILABLE');
      const project = this.register(capture.summary);
      const location = { id: locationId, revision: locationRevision };
      const indexed = this.navigation.projectCreate({
        id: project.id,
        name: record.label,
        primaryRootId: 'remote-root',
        roots: [
          {
            id: 'remote-root',
            path: record.backend.root,
            label: record.label,
            snapshotId: project.id,
            remoteLocation: location,
          },
        ],
      });
      const result: RemoteSnapshot = {
        location,
        project,
        projectId: indexed.id,
        projectRevision: indexed.revision,
        remoteTreeHash: capture.remoteTreeHash,
      };
      const { id, hash } = controlIdentity(identity);
      this.store.putReceipt(id, hash, result);
      return result;
    });
  }

  private resolve(id: string, revision: number, historical: boolean) {
    const kind = historical ? revisionKind : currentKind;
    const key = historical ? versionKey(id, revision) : id;
    const record =
      this.store.getRecord<LocationRecord>(kind, key) ?? fail('EXECUTION_LOCATION_NOT_FOUND');
    if (record.revision !== revision || (!record.active && !historical))
      fail('EXECUTION_LOCATION_REVOKED');
    return record;
  }

  handle(raw: unknown) {
    const input = command.parse(raw);
    if (input.action === 'resolve') return this.resolve(input.id, input.revision, input.historical);
    if (input.action === 'list')
      return this.store.listRecords<LocationRecord>(currentKind).map(view);
    if (input.action === 'info')
      return view(
        this.store.getRecord<LocationRecord>(currentKind, input.id) ??
          fail('EXECUTION_LOCATION_NOT_FOUND'),
      );
    if (input.action === 'disable')
      return this.write(() => {
        const record = this.resolve(input.id, input.expectedRevision, false);
        const next = { ...record, active: false, updatedAt: Date.now() };
        this.store.putRecord(currentKind, next.id, next);
        return view(next);
      });
    if (input.action !== 'store') return fail('INVALID_EXECUTION_LOCATION_COMMAND');
    return this.write(() => {
      const { config, credentialRef } = input;
      const prior = this.store.getRecord<LocationRecord>(currentKind, config.id);
      const native = config.backend.kind === 'wsl' || config.backend.kind === 'ssh';
      if (native === !!credentialRef || reserved.has(config.id)) fail('EXECUTION_LOCATION_INVALID');
      if ((prior?.revision ?? null) !== input.expectedRevision) fail('EXECUTION_LOCATION_CONFLICT');
      if (!prior && this.store.listRecords(currentKind).length >= 64)
        fail('EXECUTION_LOCATION_LIMIT');
      const revision = (prior?.revision ?? 0) + 1;
      const record: LocationRecord = {
        ...config,
        revision,
        credentialRef,
        configHash: digest({ ...config, revision }),
        active: true,
        updatedAt: Date.now(),
      };
      this.store.putRecord(currentKind, record.id, record);
      this.store.putRecord(revisionKind, versionKey(record.id, revision), record);
      return view(record);
    });
  }
}
