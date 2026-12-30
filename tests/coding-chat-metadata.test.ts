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

it('shares declarations across task selections without changing any selection', () => {
  const a = { ...packet(), hostContract: { instructions: ['first', 'second'] } };
  const b = { ...a, taskId: 'other', skills: { ...a.skills, catalog: [] } };
  function initial(source: typeof a | typeof b) {
    const parsed = codingPacket(
      JSON.stringify(source),
      { ...task, id: source.taskId },
      source.turnId,
    );
    if (!parsed) throw Error('Unrecognized packet');
    return initialPacket(parsed);
  }
  const first = initial(a);
  const second = initial(b);
  const end = first.indexOf(',"skills":');
  expect(end).toBeGreaterThan(first.indexOf('"hostContract"'));
  expect(second.slice(0, end)).toBe(first.slice(0, end));
  expect(JSON.parse(second)).toMatchObject({
    taskId: b.taskId,
    skills: b.skills,
    hostContract: b.hostContract,
  });
  expect(JSON.parse(first).taskId).toBe(task.id);
  const changed = initial({ ...a, hostContract: { instructions: ['second', 'first'] } });
  expect(changed.slice(0, end)).not.toBe(first.slice(0, end));
});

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

it('factors the verified source digest only for a complete known card', () => {
  const original = packet();
  const builtin = { ...card, version: '1.0', description: 'Read current sources' };
  const skills = { catalog: [builtin], active: { card: builtin, content } };
  const packed = render({ ...original, skills });
  const { sourceHash, ...body } = builtin;
  expect(packed.skills).toEqual({
    catalog: [{ ...body, sourceHashFrom: 'contentHash' }],
    active: { cardFrom: 'skills.catalog[0]', content },
  });
  expect(sourceHash).toBe(packed.skills.catalog[0].contentHash);
  for (const extra of [
    { version: '' },
    { description: '' },
    { sourceHashFrom: 'untrusted' },
    { additional: true },
  ]) {
    const custom = { ...builtin, ...extra };
    const input = { ...original, skills: { catalog: [custom], active: { card: custom, content } } };
    expect(render(input).skills.catalog).toEqual(input.skills.catalog);
  }
});

it('shares only the exact unquoted built-in header with its sole matching card', () => {
  const description =
    'Read the active version and preserve every source hash when reporting results.';
  const renderHeader = (desc: string, raw: string, scope: string | null = null) => {
    const bytes = '---\nname: review\ndescription: ' + raw + '\n---\n# Keep this text\n';
    const builtin = {
      ...card,
      scope,
      version: '1',
      description: desc,
      sourceHash: hash(bytes),
      contentHash: hash(bytes),
    };
    const p = packet();
    Object.assign(p, { skills: { catalog: [builtin], active: { card: builtin, content: bytes } } });
    const view = render(p).skills;
    expect(view.active.content).toBe(bytes);
    return view.catalog[0];
  };
  const shown = renderHeader(description, description);
  expect(shown.nameAndDescriptionFrom).toBe('active.content frontmatter');
  expect(shown).not.toHaveProperty('description');
  expect(shown).not.toHaveProperty('name');
  expect(shown.sourceHashFrom).toBe('contentHash');
  for (const text of [
    'short',
    description + ' ',
    description + '\nname: other',
    '|' + description,
    '"' + description + '"',
  ]) {
    expect(renderHeader(text, text)).toMatchObject({ description: text, name: 'review' });
  }
  expect(renderHeader(description, description + '!').description).toBe(description);
  expect(renderHeader(description, description, 'src').description).toBe(description);
});

it('keeps section order, the full conditional wording and unfamiliar rows intact', () => {
  const sections = ['core', 'mode-coding', 'edit'].map((id) => ({
    id,
    title: 'Section ' + id,
    content: id + '\n中\r\n',
  }));
  const after = { id: 'check-blocked', title: 'Limited', content: 'Check alternatives.' };
  const layer = {
    name: 'Horae AGENTS.md',
    origin: 'builtin',
    hash: hash('guidance'),
    sections,
    afterEditWithoutExecution: after,
  };
  const view = (value: object) => {
    const p = packet();
    Object.assign(p.agentMd, { layers: [value] });
    return render(p).agentMd.layers[0];
  };
  const packed = view(layer);
  expect(packed.sectionFields).toEqual(['id', 'title', 'content']);
  expect(packed.sections).toEqual(sections.map((s) => [s.id, s.title, s.content]));
  expect(packed.afterEditWithoutExecution).toEqual([after.id, after.title, after.content]);
  for (const patch of [
    { origin: 'personal' },
    { hash: '?' },
    { sectionFields: [] },
    { sections: sections.slice(1) },
    { afterEditWithoutExecution: { ...after, scope: 'transient' } },
    { sections: [...sections, { ...after, id: 'other', title: false }] },
    { sections: [...sections, after] },
  ]) {
    const other = { ...layer, ...patch };
    expect(view(other)).toEqual(other);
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

it('resolves a self-snapshot only from the original working copy grant, even after later edits', () => {
  const source = packet();
  const ws = source.workspaceAccess;
  ws.id = ws.snapshotId = '12345678-1234-4abc-9def-123456789abc';
  ws.sequence = 0;
  ws.manifestHash = ws.baseManifestHash;
  const start = render(source);
  expect(start.workspaceAccess).toMatchObject({
    id: ws.id,
    snapshotIdFrom: 'id',
    manifestHash: ws.manifestHash,
    revisionHash: ws.revisionHash,
    baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess',
  });
  expect(start.workspaceAccess).not.toHaveProperty('snapshotId');
  const later = structuredClone(source);
  later.workspaceAccess.sequence = 2;
  later.workspaceAccess.manifestHash = hash('edited');
  later.workspaceAccess.revisionHash = hash('new revision');
  const validate = (patch: object) =>
    issuedPacket(JSON.stringify(later), {
      ...start,
      workspaceAccess: { ...start.workspaceAccess, ...patch },
    });
  expect(validate({})?.start.snapshotId).toBe(ws.id);
  expect(validate({})?.current.ws).toEqual(later.workspaceAccess);
  // The older format keeps the original member order.
  const full = Object.fromEntries(
    Object.entries(ws).filter(([k]) => k !== 'capabilityManifestHash'),
  );
  expect(
    issuedPacket(JSON.stringify(later), { ...start, workspaceAccess: full })?.start.snapshotId,
  ).toBe(ws.id);
  const { baseManifestHash: _m, baseSnapshotId: _s, ...old } = full;
  const prior = {
    ...start,
    workspaceAccess: { ...old, baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess' },
  };
  expect(issuedPacket(JSON.stringify(later), prior)?.start.snapshotId).toBe(ws.id);
  for (const patch of [
    { snapshotId: ws.id },
    { id: 'different' },
    { sequence: 1 },
    { snapshotIdFrom: undefined },
    { snapshotIdFrom: 'projectSnapshotAccess' },
    { manifestHash: hash('wrong') },
    { authorizationVersion: 1 },
  ]) {
    expect(validate(patch)).toBeUndefined();
  }
  const { snapshotIdFrom: marker, ...untrusted } = start.workspaceAccess;
  expect(marker).toBe('id');
  expect(
    issuedPacket(JSON.stringify(later), { ...start, workspaceAccess: untrusted }),
  ).toBeUndefined();
  later.workspaceAccess.snapshotId = 'other';
  expect(validate({})).toBeUndefined();
  for (const patch of [
    { sequence: 1 },
    { manifestHash: hash('edited') },
    { snapshotId: 'other' },
    { id: 'short', snapshotId: 'short' },
    { baseSnapshotId: 'another' },
    { snapshotIdFrom: 'custom' },
  ]) {
    const copy = structuredClone(source);
    Object.assign(copy.workspaceAccess, patch);
    const model = render(copy);
    expect(model.workspaceAccess.snapshotId).toBe(copy.workspaceAccess.snapshotId);
    expect(model.workspaceAccess.snapshotIdFrom).not.toBe('id');
  }
});

it('shares an identical initial manifest without aliasing either grant or an edited head', () => {
  const p = packet();
  const ws = p.workspaceAccess;
  ws.id = ws.snapshotId = '12345678-1234-4abc-9def-123456789abc';
  ws.sequence = 0;
  ws.manifestHash = ws.baseManifestHash;
  const counts = { fileCount: 2, totalBytes: 85, partial: false };
  Object.assign(ws, counts);
  Object.assign(p.projectSnapshotAccess, counts);
  const initial = render(p);
  const visible = initial.projectSnapshotAccess;
  const fields = ['manifestHash', 'fileCount', 'partial', 'totalBytes'];
  expect(visible.fromWorkspaceAccess).toEqual(fields);
  expect(visible.allowedTools).toEqual(['project.read']);
  for (const key of fields) expect(visible).not.toHaveProperty(key);
  expect(initial.workspaceAccess).toMatchObject({
    ...counts,
    baseManifestHashFrom: 'manifestHash',
    baseSnapshotIdFrom: 'projectSnapshotAccess',
    manifestHash: ws.manifestHash,
    revisionHash: ws.revisionHash,
    snapshotIdFrom: 'id',
  });
  const later = structuredClone(p);
  Object.assign(later.workspaceAccess, {
    fileCount: 3,
    totalBytes: 95,
    sequence: 1,
    revisionHash: hash('after'),
    manifestHash: hash('changed'),
  });
  const check = (w = {}, project = {}) =>
    issuedPacket(JSON.stringify(later), {
      ...initial,
      workspaceAccess: { ...initial.workspaceAccess, ...w },
      projectSnapshotAccess: { ...visible, ...project },
    });
  expect(check()?.start.snapshotId).toBe(ws.id);
  expect(check()?.current.ws).toEqual(later.workspaceAccess);
  for (const bad of [
    { sequence: 1 },
    { manifestHash: hash('changed') },
    { snapshotId: ws.id },
    { fileCount: 3 },
    { totalBytes: 0 },
    { partial: true },
    { allowedTools: ['workspace.read'] },
    { baseSnapshotIdFrom: 'taskId' },
    { baseManifestHashFrom: 'revisionHash' },
    { baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess' },
    { authorizationVersion: 1 },
  ])
    expect(check(bad)).toBeUndefined();
  for (const bad of [
    { snapshotId: 'other' },
    { state: 'REVOKED' },
    { allowedTools: [] },
    { fromWorkspaceAccess: fields.slice().reverse() },
    { fromWorkspaceAccess: ['revisionHash'] },
    ...fields.map((key) => ({ [key]: initial.workspaceAccess[key] })),
  ])
    expect(check({}, bad)).toBeUndefined();
  for (const bad of [
    { fileCount: 3 },
    { totalBytes: 0 },
    { partial: true },
    { baseManifestHashFrom: 'custom' },
    { baseSnapshotIdFrom: 'other' },
  ]) {
    const changed = structuredClone(p);
    Object.assign(changed.workspaceAccess, bad);
    expect(render(changed).projectSnapshotAccess.manifestHash).toBe(ws.manifestHash);
  }
  const { capabilityManifestHash: _, ...project } = p.projectSnapshotAccess;
  const {
    baseManifestHashFrom: _a,
    baseSnapshotIdFrom: _b,
    snapshotIdFrom: _i,
    ...other
  } = initial.workspaceAccess;
  const legacy = {
    ...other,
    baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess',
    snapshotIdFrom: 'id',
  };
  expect(
    issuedPacket(JSON.stringify(later), {
      ...initial,
      workspaceAccess: legacy,
      projectSnapshotAccess: project,
    })?.start.snapshotId,
  ).toBe(ws.id);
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
