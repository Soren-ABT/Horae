import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  codingPacket,
  initialPacket,
  issuedPacket,
} from '../packages/kernel/src/coding-chat-packets.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const task = { id: 'task', inputVersion: 2, contractVersion: 3, authorizationVersion: 4 };
const content = 'Keep the BOM.\r\n按顺序检查每个文件，不覆盖用户目标。';
const card = {
  owner: 'BUILTIN',
  name: 'review',
  locator: 'review.md',
  scope: null,
  sourceHash: hash(content),
  contentHash: hash(content),
};
function packet() {
  const project = {
    state: 'ACTIVE',
    authorizationVersion: 4,
    allowedTools: ['project.read'],
    snapshotId: 'base',
    manifestHash: hash('base'),
    capabilityManifestHash: hash('turn'),
  };
  return {
    mode: 'coding',
    version: 1,
    taskId: task.id,
    inputVersion: 2,
    contractVersion: 3,
    turnId: 'a',
    turnOrdinal: 1,
    messages: [],
    projectToolObservations: [],
    omittedAssistantMessages: [],
    omittedToolObservations: [],
    recalledMessageIds: [],
    recalledToolRequestIds: [],
    rootAuthority: {
      goal: 'Keep skills.catalog[0] and projectSnapshotAccess as literal text.',
      hardConstraints: ['Do not remove me.'],
      acceptanceCriteria: [{ id: 'a', text: 'Preserve the original file hashes.' }],
    },
    projectSnapshotAccess: project,
    workspaceAccess: {
      state: 'ACTIVE',
      authorizationVersion: 4,
      allowedTools: ['workspace.edit', 'workspace.read'],
      writeScope: 'WORKING_COPY',
      baseManifestHash: project.manifestHash,
      baseSnapshotId: project.snapshotId,
      id: 'w',
      snapshotId: 'snapshot',
      revisionHash: hash('revision'),
      manifestHash: hash('edited'),
      sequence: 3,
      capabilityManifestHash: project.capabilityManifestHash,
    },
    agentMd: {
      layers: [{ origin: 'builtin', hash: hash('rules'), sections: [{ id: 'do', content }] }],
      directory: ['edit', 'verify', 'extend', '保存'].map((id) => ({
        origin: 'builtin',
        id,
        title: id + ' # 1',
      })),
      referenceCount: 7,
      read: 'Read the chosen entry first.',
    },
    skills: { catalog: [{ ...card }], active: { card: { ...card }, content } },
  };
}
type Source = ReturnType<typeof packet>;
function render(input: Source) {
  const frozen = structuredClone(input);
  const parsed = codingPacket(JSON.stringify(input), task, input.turnId);
  if (!parsed) throw Error('Unrecognized packet');
  const projected = JSON.parse(initialPacket(parsed));
  expect(input).toEqual(frozen);
  return projected;
}

it('retains the entire goal, current head, catalog and every ordered directory entry', () => {
  const source = packet();
  const result = render(source);
  expect(result.rootAuthority).toEqual(source.rootAuthority);
  expect(result.skills).toEqual({
    catalog: [card],
    active: { cardFrom: 'skills.catalog[0]', content },
  });
  expect(result.agentMd).toEqual({
    ...source.agentMd,
    directory: {
      origin: 'builtin',
      fields: ['id', 'title'],
      rows: source.agentMd.directory.map((d) => [d.id, d.title]),
    },
  });
  const { baseSnapshotId, baseManifestHash, capabilityManifestHash, ...live } =
    source.workspaceAccess;
  expect(result.workspaceAccess).toEqual({
    ...live,
    baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess',
  });
  expect(result.projectSnapshotAccess).toEqual({
    ...source.projectSnapshotAccess,
    capabilityManifestHash: undefined,
  });
  expect(result.projectSnapshotAccess.snapshotId).toBe(baseSnapshotId);
  expect(result.projectSnapshotAccess.manifestHash).toBe(baseManifestHash);
  expect(JSON.stringify(result)).not.toContain(capabilityManifestHash);
});

it('factors the verified source digest only for a complete known card',()=>{
  const original=packet();
  const builtin={...card,version:'1.0',description:'Read current sources'};
  const skills={catalog:[builtin],active:{card:builtin,content}};
  const packed=render({...original,skills});
  const {sourceHash,...body}=builtin;
  expect(packed.skills).toEqual({catalog:[{...body,sourceHashFrom:'contentHash'}],
    active:{cardFrom:'skills.catalog[0]',content}});
  expect(sourceHash).toBe(packed.skills.catalog[0].contentHash);
  for(const extra of [{version:''},{description:''},{sourceHashFrom:'untrusted'},{additional:true}]){
    const custom={...builtin,...extra};
    const input={...original,skills:{catalog:[custom],active:{card:custom,content}}};
    expect(render(input).skills.catalog).toEqual(input.skills.catalog);
  }
});

it('keeps divergent and extended cards, personal guidance and mixed directory entries inline', () => {
  for (const mutate of [
    (p: Source) => (p.skills.catalog[0]!.name = 'other'),
    (p: Source) => (p.skills.active.content += '!'),
    (p: Source) => p.skills.catalog.push({ ...card }),
    (p: Source) => {
      p.skills.active.card.owner = p.skills.catalog[0]!.owner = 'PERSONAL';
    },
    (p: Source) => {
      p.skills.active.card.sourceHash = p.skills.catalog[0]!.sourceHash = hash('source');
    },
    (p: Source) => Object.assign(p.skills.active, { extra: true }),
  ]) {
    const input = packet();
    mutate(input);
    expect(render(input).skills).toEqual(input.skills);
  }
  for (const mutate of [
    (p: Source) => (p.agentMd.directory[0]!.origin = 'personal'),
    (p: Source) => p.agentMd.layers.push({ ...p.agentMd.layers[0]!, origin: 'personal' }),
    (p: Source) => Object.assign(p.agentMd.layers[0]!, { usage: 'historical' }),
    (p: Source) => Object.assign(p.agentMd.directory[0]!, { extra: 'keep this' }),
    (p: Source) => p.agentMd.directory.splice(2),
  ]) {
    const input = packet();
    mutate(input);
    expect(render(input).agentMd).toEqual(input.agentMd);
  }
});

it('derives base links only from the frozen grants and still reads older full grants', () => {
  const source = packet();
  const view = render(source);
  const later = packet();
  later.turnId = 'b';
  later.turnOrdinal = 2;
  later.workspaceAccess.sequence++;
  later.workspaceAccess.manifestHash = hash('new');
  later.workspaceAccess.revisionHash = hash('next');
  const wire = JSON.stringify(later);
  expect(issuedPacket(wire, view)?.current.ws).toEqual(later.workspaceAccess);
  const { capabilityManifestHash: _, ...full } = source.workspaceAccess;
  expect(issuedPacket(wire, { ...view, workspaceAccess: full })).toBeDefined();
  for (const patch of [
    { baseManifestHashAndSnapshotIdFrom: 'messages[0]' },
    { baseManifestHashAndSnapshotIdFrom: undefined },
    { baseManifestHash: source.workspaceAccess.baseManifestHash },
    { baseSnapshotId: source.workspaceAccess.baseSnapshotId },
    { snapshotId: 'other' },
    { authorizationVersion: 5 },
    { writeScope: 'PROJECT_DIRECTORY' },
    { allowedTools: ['workspace.read'] },
    { id: 'other' },
  ])
    expect(
      issuedPacket(wire, { ...view, workspaceAccess: { ...view.workspaceAccess, ...patch } }),
    ).toBeUndefined();
  for (const patch of [
    { manifestHash: hash('wrong') },
    { snapshotId: 'wrong' },
    { state: 'REVOKED' },
    { authorizationVersion: 5 },
    { allowedTools: [] },
  ])
    expect(
      issuedPacket(wire, {
        ...view,
        projectSnapshotAccess: { ...view.projectSnapshotAccess, ...patch },
      }),
    ).toBeUndefined();
  for (const change of [{ baseManifestHash: hash('other') }, { baseSnapshotId: 'other' }]) {
    const current = packet();
    Object.assign(current.workspaceAccess, change);
    const legacy = render(current);
    expect(legacy.workspaceAccess).toEqual({ ...full, ...change });
    expect(issuedPacket(JSON.stringify(current), view)).toBeUndefined();
    expect(issuedPacket(JSON.stringify(current), legacy)).toBeDefined();
  }
});
