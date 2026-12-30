import { createHash } from 'node:crypto';
import type { Task } from '../../contracts/src/index.js';
import { FileTargetsSchema } from '../../contracts/src/file-delivery.js';
import { SkillCardSchema } from '../../contracts/src/skills.js';
import { chatCheckpoint } from './coding-checkpoint.js';
import { initialCodingSchemas } from './coding-chat-schemas.js';
import { runtimeObjectId } from './object-state.js';
export const chatFormat = 'coding-transcript-v1';

export type Row = Record<string, unknown>;
export const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const empty = (v: unknown) => Array.isArray(v) && !v.length;
const rows = (v: unknown): v is Row[] => Array.isArray(v) && v.every(record);
const except = (r: Row, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !fields.includes(k)));

const changing = [
  'turnId',
  'turnOrdinal',
  'agentMd',
  'historyPages',
  'objects',
  'projectSnapshotAccess',
  'workspaceAccess',
  'messages',
  'projectToolObservations',
  'untrustedFrontierProposal',
  'codingCheckpoint',
  'continuationPoint',
  'readRecovery',
  'deliveryProgress',
];
const workspaceState = [
  'capabilityManifestHash',
  'manifestHash',
  'revisionHash',
  'sequence',
  'totalBytes',
  'fileCount',
];

export type ChatBinding = Pick<
  Task,
  'id' | 'authorizationVersion' | 'inputVersion' | 'contractVersion'
>;

// Compare all unrecognized fields, user goals, user supplements, grants,
// procedures and project instructions by value. A policy change must never
// inherit an older projection just because a workspace ID happens to match.
export function codingPacket(text: string, task: ChatBinding, turnId: string) {
  try {
    return checkedPacket(JSON.parse(text), task, turnId);
  } catch {
    return;
  }
}

function checkedPacket(p: unknown, task: ChatBinding, turnId: string) {
  if (
    !record(p) ||
    p.version !== 1 ||
    p.mode !== 'coding' ||
    !record(p.rootAuthority) ||
    p.taskId !== task.id ||
    p.inputVersion !== task.inputVersion ||
    p.contractVersion !== task.contractVersion ||
    p.turnId !== turnId ||
    !Number.isSafeInteger(p.turnOrdinal) ||
    p.scopeId ||
    p.readOnly ||
    p.reasoning ||
    p.ongoingDiscussion ||
    p.dialogueReports ||
    p.sessionGoal ||
    p.researchAccess ||
    p.cluster ||
    p.coordination ||
    p.currentPacket ||
    p.retiredHistory ||
    p.codingTranscript ||
    p.userHistoryWindow ||
    p.historyDigest ||
    p.sourceRecallPages ||
    !empty(p.omittedAssistantMessages) ||
    !empty(p.omittedToolObservations) ||
    !empty(p.recalledMessageIds) ||
    !empty(p.recalledToolRequestIds) ||
    !rows(p.messages) ||
    !rows(p.projectToolObservations)
  )
    return;
  const ws = p.workspaceAccess,
    project = p.projectSnapshotAccess;
  if (
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    typeof ws.id !== 'string' ||
    !ws.id ||
    !hash(ws.revisionHash) ||
    !hash(ws.manifestHash) ||
    !Number.isSafeInteger(ws.sequence) ||
    Number(ws.sequence) < 0 ||
    typeof ws.snapshotId !== 'string' ||
    !ws.snapshotId ||
    ws.authorizationVersion !== task.authorizationVersion ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.edit') ||
    !ws.allowedTools.includes('workspace.read') ||
    (project != null &&
      (!record(project) ||
        project.authorizationVersion !== task.authorizationVersion ||
        project.state !== 'ACTIVE' ||
        !hash(project.manifestHash)))
  )
    return;
  const messages = p.messages,
    observations = p.projectToolObservations;
  const stable = {
    base: except(p, changing),
    workspace: except(ws, workspaceState),
    project: record(project) ? except(project, ['capabilityManifestHash']) : project,
  };
  return { p, ws, project, stable, messages, observations, ordinal: Number(p.turnOrdinal) };
}
export type ChatPacket = NonNullable<ReturnType<typeof codingPacket>>;

// Only the state of a target may advance with an edit. Keep the complete new
// checklist, including appendOnly, without carrying it over to other paths.
function sameDeliveryTargets(a: unknown, b: unknown) {
  if (same(a, b)) return true;
  if (!record(a) || !record(b) || !same(except(a, ['targets']), except(b, ['targets'])))
    return false;
  const before = FileTargetsSchema.safeParse(a.targets);
  const after = FileTargetsSchema.safeParse(b.targets);
  return (
    before.success &&
    after.success &&
    before.data.length === after.data.length &&
    before.data.every((t, i) => t.path === after.data[i]!.path)
  );
}

// Name and description are also the first two literal frontmatter lines of
// some built-in skills. Match bytes, not a YAML interpretation. Retain both
// fields on short, multiline, quoted or otherwise unfamiliar cards.
function initialCard(card: Row, content: string) {
  const { sourceHash: _, ...entry } = card;
  const { name, description, ...rest } = entry;
  if (
    typeof name !== 'string' ||
    typeof description !== 'string' ||
    description.length < 64 ||
    description.trim() !== description ||
    /^[>|"']|[\r\n]/.test(description) ||
    !content.startsWith('---\nname: ' + name + '\ndescription: ' + description + '\n---\n')
  )
    return { ...entry, sourceHashFrom: 'contentHash' };
  return {
    ...rest,
    sourceHashFrom: 'contentHash',
    nameAndDescriptionFrom: 'active.content frontmatter',
  };
}

// Reuse the column names across the built-in section rows, preserving every
// title, byte of guidance and the boundary of the conditional instruction.
function initialSections(layer: Row) {
  const fields = ['id', 'title', 'content'];
  const cell = (r: unknown): r is Row =>
    record(r) &&
    Object.keys(r).length === 3 &&
    fields.every((k) => typeof r[k] === 'string' && r[k] !== '');
  const { sections, afterEditWithoutExecution: after } = layer;
  if (
    layer.origin !== 'builtin' ||
    typeof layer.name !== 'string' ||
    !hash(layer.hash) ||
    Object.keys(layer).length !== 5 ||
    !Array.isArray(sections) ||
    sections.length < 3 ||
    !sections.every(cell) ||
    !cell(after) ||
    after.id !== 'check-blocked' ||
    sections.some((s) => s.id === after.id)
  )
    return layer;
  const tuple = (r: Row) => fields.map((k) => r[k]);
  const { sections: _s, afterEditWithoutExecution: _a, ...rest } = layer;
  return {
    ...rest,
    sectionFields: fields,
    sections: sections.map(tuple),
    afterEditWithoutExecution: tuple(after),
  };
}

// Only the model copy can use aliases. Keep the selected text, source and
// content hashes, catalog order and layer selection. Custom formats stay full.
function initialMetadata(input: Row) {
  const { skills, agentMd } = input;
  const next = { ...input };
  if (
    record(skills) &&
    Object.keys(skills).length === 2 &&
    Array.isArray(skills.catalog) &&
    skills.catalog.length === 1 &&
    record(skills.active) &&
    Object.keys(skills.active).length === 2 &&
    typeof skills.active.content === 'string'
  ) {
    const { card, content } = skills.active;
    if (
      record(card) &&
      card.owner === 'BUILTIN' &&
      card.scope === null &&
      card.contentHash === card.sourceHash &&
      card.contentHash === sha(content) &&
      same(card, skills.catalog[0])
    ) {
      const catalog = SkillCardSchema.safeParse(card).success
        ? [initialCard(card, content)]
        : skills.catalog;
      next.skills = { catalog, active: { cardFrom: 'skills.catalog[0]', content } };
    }
  }
  if (
    record(agentMd) &&
    rows(agentMd.layers) &&
    agentMd.layers.length === 1 &&
    agentMd.layers[0]!.origin === 'builtin' &&
    !('usage' in agentMd.layers[0]!) &&
    rows(agentMd.directory) &&
    agentMd.directory.length >= 4 &&
    agentMd.directory.every(
      (e) =>
        e.origin === 'builtin' &&
        typeof e.id === 'string' &&
        typeof e.title === 'string' &&
        Object.keys(e).length === 3,
    )
  )
    next.agentMd = {
      ...agentMd,
      layers: [initialSections(agentMd.layers[0]!)],
      directory: {
        origin: 'builtin',
        fields: ['id', 'title'],
        rows: agentMd.directory.map((e) => [e.id, e.title]),
      },
    };
  return next;
}

// Only share the immutable base. The active workspace head, project identity,
// permission lists, versions and all other fields remain literal, even at 0.
function baseProjection(ws: Row, project: unknown): Row {
  const { baseManifestHash, baseSnapshotId, ...rest } = ws;
  if (
    'baseManifestHashAndSnapshotIdFrom' in ws ||
    !record(project) ||
    project.state !== 'ACTIVE' ||
    project.authorizationVersion !== ws.authorizationVersion ||
    !hash(baseManifestHash) ||
    baseManifestHash !== project.manifestHash ||
    typeof baseSnapshotId !== 'string' ||
    !baseSnapshotId ||
    baseSnapshotId !== project.snapshotId
  )
    return ws;
  return { ...rest, baseManifestHashAndSnapshotIdFrom: 'projectSnapshotAccess' };
}

// A new working copy may be its own snapshot. Reuse the local id only on
// an unchanged, authorized base. Manifest and revision pins stay literal.
function initialWorkspace(ws: Row, project: unknown): Row {
  const base = baseProjection(ws, project);
  if (
    base === ws ||
    'snapshotIdFrom' in ws ||
    ws.sequence !== 0 ||
    ws.manifestHash !== ws.baseManifestHash ||
    typeof ws.id !== 'string' ||
    ws.snapshotId !== ws.id ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(ws.id)
  )
    return base;
  const { snapshotId: _, ...other } = base;
  return { ...other, snapshotIdFrom: 'id' };
}

function startingWorkspace(stable: Row, project: unknown, start: Row): Row | undefined {
  const visible = except(start, workspaceState);
  // Replay full historical grants as issued. Never dereference an arbitrary
  // model-supplied pointer. Recompute the projection from the frozen grant.
  if (same(stable, visible) || same(baseProjection(stable, project), visible)) return start;
  if (start.snapshotIdFrom !== 'id' || 'snapshotId' in start) return;
  const expected = initialWorkspace(
    { ...stable, sequence: start.sequence, manifestHash: start.manifestHash },
    project,
  );
  if (!same(except(expected, workspaceState), visible)) return;
  const { snapshotIdFrom: _, ...rest } = start;
  return { ...rest, snapshotId: stable.snapshotId };
}

const sharedFields = ['manifestHash', 'fileCount', 'partial', 'totalBytes'];
// At revision zero only, the frozen manifest and counts can be identical.
// Both source identities and permission lists stay independent. Every link
// points to a literal field, including the original base of the workspace.
function sharedOrigin(ws: Row, project: unknown) {
  if (
    !record(project) ||
    'fromWorkspaceAccess' in project ||
    ws.snapshotIdFrom !== 'id' ||
    'snapshotId' in ws ||
    ws.sequence !== 0 ||
    ws.baseManifestHashAndSnapshotIdFrom !== 'projectSnapshotAccess' ||
    ['baseSnapshotIdFrom', 'baseManifestHashFrom', 'baseManifestHash', 'baseSnapshotId'].some(
      (k) => k in ws,
    ) ||
    !Number.isSafeInteger(ws.fileCount) ||
    Number(ws.fileCount) < 0 ||
    !Number.isSafeInteger(ws.totalBytes) ||
    Number(ws.totalBytes) < 0 ||
    typeof ws.partial !== 'boolean' ||
    sharedFields.some((k) => ws[k] !== project[k])
  )
    return;
  return {
    projectSnapshotAccess: { ...except(project, sharedFields), fromWorkspaceAccess: sharedFields },
    workspaceAccess: {
      ...except(ws, ['baseManifestHashAndSnapshotIdFrom', 'snapshotIdFrom']),
      baseSnapshotIdFrom: 'projectSnapshotAccess',
      baseManifestHashFrom: 'manifestHash',
      snapshotIdFrom: 'id',
    },
  };
}

// An abbreviated project grant supplies no authority. Validate the exact
// paired spelling against the original grants, then use the frozen project.
function boundStart(current: ChatPacket, ws: Row, visible: unknown): Row | undefined {
  const { workspace, project } = current.stable;
  if (same(project, visible)) return startingWorkspace(workspace, project, ws);
  const start = initialWorkspace(
    {
      ...workspace,
      sequence: ws.sequence,
      manifestHash: ws.manifestHash,
      fileCount: ws.fileCount,
      totalBytes: ws.totalBytes,
    },
    project,
  );
  const expected = sharedOrigin(start, project);
  if (
    expected &&
    same(expected.projectSnapshotAccess, visible) &&
    same(except(expected.workspaceAccess, workspaceState), except(ws, workspaceState))
  ) {
    const { snapshotIdFrom: _, ...rest } = ws;
    return { ...rest, snapshotId: workspace.snapshotId };
  }
}

// Project-list evidence still has to match the immutable observation digest.
// This only locates that literal in the exact first request, before issuance.
export function visibleProjectHash(start: Row, project: Row) {
  if ('manifestHash' in project) return project.manifestHash;
  const ws = start.workspaceAccess;
  if (
    record(ws) &&
    ws.sequence === 0 &&
    ws.baseManifestHashFrom === 'manifestHash' &&
    ws.baseSnapshotIdFrom === 'projectSnapshotAccess' &&
    same(project.fromWorkspaceAccess, sharedFields)
  )
    return ws.manifestHash;
}

// The issued prompt is the immutable pre-transport packet. Compare only the
// identities and grants shared by both representations. Turn-local fields
// (including the capability manifest) are never taken from the first turn.
export function issuedPacket(text: string, initial: Row) {
  const ws = initial.workspaceAccess;
  if (
    !record(ws) ||
    !hash(ws.revisionHash) ||
    !hash(ws.manifestHash) ||
    !Number.isSafeInteger(ws.sequence) ||
    Number(ws.sequence) < 0 ||
    typeof initial.taskId !== 'string' ||
    typeof ws.authorizationVersion !== 'number' ||
    typeof initial.inputVersion !== 'number' ||
    typeof initial.contractVersion !== 'number' ||
    initial.mode !== 'coding' ||
    initial.version !== 1 ||
    !empty(initial.projectToolObservations)
  )
    return;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  if (
    !record(raw) ||
    'readRecovery' in raw ||
    'readRecovery' in initial ||
    typeof raw.turnId !== 'string' ||
    !raw.turnId
  )
    return;
  const current = checkedPacket(
    raw,
    {
      id: initial.taskId,
      inputVersion: initial.inputVersion,
      contractVersion: initial.contractVersion,
      authorizationVersion: ws.authorizationVersion,
    },
    raw.turnId,
  );
  if (
    !current ||
    !same(current.p.rootAuthority, initial.rootAuthority) ||
    !sameDeliveryTargets(initial.deliveryProgress, current.p.deliveryProgress)
  )
    return;
  const start = boundStart(current, ws, initial.projectSnapshotAccess);
  if (start) return { current, start };
}

export function initialPacket({ p, ws, project }: ChatPacket, memorySourcesClear?: boolean) {
  const { rootAuthority, messages, ...base } = except(p, [
    'turnId',
    'turnOrdinal',
    'historyPages',
    'workspaceAccess',
    'projectSnapshotAccess',
  ]);
  // Task selection changes more often than the host's declarations. Keep
  // their shared prefix intact without reordering any arrays or messages.
  const { skills, taskId, ...common } = initialMetadata(
    initialCodingSchemas(base, messages, memorySourcesClear),
  );
  const projectSnapshotAccess = record(project)
    ? except(project, ['capabilityManifestHash'])
    : project;
  const workspaceAccess = initialWorkspace(except(ws, ['capabilityManifestHash']), project);
  const grants = !('snapshotIdFrom' in ws || 'baseManifestHashAndSnapshotIdFrom' in ws)
    ? sharedOrigin(workspaceAccess, projectSnapshotAccess)
    : undefined;
  return JSON.stringify({
    codingTranscript: chatFormat,
    ...common,
    skills,
    taskId,
    ...(grants ?? { projectSnapshotAccess, workspaceAccess }),
    rootAuthority,
    messages,
  });
}

// Agent guidance can load another section of the *same* immutable document.
// Never replay an obsolete section, changed layer, selection order or hash.
function addedSections(old: unknown, next: unknown, delta: Row) {
  if (same(old, next)) return true;
  if (
    !record(old) ||
    !record(next) ||
    !rows(old.layers) ||
    !rows(next.layers) ||
    !same(except(old, ['layers']), except(next, ['layers'])) ||
    old.layers.length !== next.layers.length
  )
    return false;
  const additions = [];
  for (const [layer, prev] of old.layers.entries()) {
    const current = next.layers[layer]!;
    if (
      !hash(prev.hash) ||
      !same(except(prev, ['sections']), except(current, ['sections'])) ||
      !rows(prev.sections) ||
      !rows(current.sections) ||
      !same(prev.sections, current.sections.slice(0, prev.sections.length))
    )
      return false;
    const sections = current.sections.slice(prev.sections.length);
    if (sections.length) additions.push({ layer, sections });
  }
  if (additions.length) delta.agentMdAppend = additions;
  return true;
}

function historyPageUpdate(a: unknown, b: unknown) {
  if (same(a, b)) return true;
  if (!record(a) || !record(b) || !same(Object.keys(a), Object.keys(b))) return false;
  for (const key of Object.keys(a)) {
    const old = a[key],
      next = b[key];
    if (
      !record(old) ||
      !record(next) ||
      !same(except(old, ['total']), except(next, ['total'])) ||
      old.previousOffset != null ||
      old.nextOffset != null
    )
      return false;
  }
  return true;
}

// Generated object listings are still available via objects.list. An unrelated
// object or a changed directory grant must pass through the full packet path.
function objectUpdate(old: ChatPacket, next: ChatPacket, canList: boolean) {
  const a = old.p.objects,
    b = next.p.objects;
  if (same(a, b)) return true;
  if (
    !canList ||
    !record(a) ||
    !record(b) ||
    !rows(a.refs) ||
    !rows(b.refs) ||
    !same(except(a, ['refs']), except(b, ['refs']))
  )
    return false;
  if (
    new Set(a.refs.map((r) => r.id)).size !== a.refs.length ||
    new Set(b.refs.map((r) => r.id)).size !== b.refs.length
  )
    return false;
  const resources = (refs: Row[], packet: ChatPacket) => {
    const byId = new Map<string, Row>();
    const taskId = packet.p.taskId;
    if (typeof taskId !== 'string') return refs;
    for (const row of packet.observations) {
      const { requestId, resultArtifactHash, name } = row;
      if (
        typeof requestId !== 'string' ||
        typeof resultArtifactHash !== 'string' ||
        typeof name !== 'string' ||
        typeof row.content !== 'string'
      )
        continue;
      const id = runtimeObjectId(
        taskId,
        null,
        requestId,
        resultArtifactHash,
        'tool-result',
        name + '.json',
      );
      byId.set(id, row);
    }
    return refs.filter((r) => {
      const source = typeof r.id === 'string' && byId.get(r.id);
      return (
        !source ||
        r.kind !== 'tool-result' ||
        r.mediaType !== 'application/json' ||
        r.version !== source.resultArtifactHash ||
        r.label !== source.name + '.json' ||
        typeof source.content !== 'string' ||
        r.size !== Buffer.byteLength(source.content) ||
        Object.keys(r).length !== 6
      );
    });
  };
  return same(resources(a.refs, old), resources(b.refs, next));
}

function assistant(row: Row, p: Row) {
  return (
    row.role === 'assistant' &&
    row.authority === 'untrusted-assistant-work' &&
    row.currentVersion === true &&
    row.inputVersion === p.inputVersion &&
    row.contractVersion === p.contractVersion &&
    typeof row.text === 'string' &&
    typeof row.id === 'string' &&
    sha(row.text) === row.artifactHash
  );
}

function sameObservation(a: Row, b: Row) {
  // Required is a local packing constraint. Currency of older workspace
  // observations follows the exact latest successful revision in the log.
  return same({ ...a, required: b.required, currentVersion: b.currentVersion }, b);
}

export function packetDelta(
  old: ChatPacket,
  next: ChatPacket,
  assistantText: string,
  count: number,
  canList: boolean,
  refs: Set<string>,
  settled: number,
) {
  const { p, messages, observations } = next;
  const delta: Row = {};
  if (!same(old.p.deliveryProgress, p.deliveryProgress)) {
    if (
      old.ws.revisionHash === next.ws.revisionHash ||
      !sameDeliveryTargets(old.p.deliveryProgress, p.deliveryProgress)
    )
      return;
    delta.deliveryProgress = p.deliveryProgress;
  }
  if (
    old.ordinal >= next.ordinal ||
    !same(old.stable, next.stable) ||
    !historyPageUpdate(old.p.historyPages, p.historyPages) ||
    !objectUpdate(old, next, canList) ||
    !addedSections(old.p.agentMd, p.agentMd, delta) ||
    !same(old.messages, messages.slice(0, old.messages.length)) ||
    observations.length !== old.observations.length + settled ||
    old.observations.some((r, i) => !sameObservation(r, observations[i]!)) ||
    observations.some(
      (row) =>
        row.currentVersion !==
        (row.workspaceId === undefined || row.resultRevisionHash === next.ws.revisionHash),
    )
  )
    return;

  const added = messages.slice(old.messages.length);
  if (!added.every((m) => assistant(m, p))) return;
  const first = added.shift();
  if (!first) return;
  if (first.text !== assistantText) {
    if (!assistantText && first.text === 'Requested ' + count + ' tool operation(s).')
      refs.add(JSON.stringify([chatFormat, 'message', first.id, first.artifactHash]));
    else delta.untrustedAssistantWork = first;
  }
  // An interrupted text answer can be recorded in the public transcript
  // without committing a native completion. Retain the complete public text.
  const partial = added.shift();
  let continuationPoint = p.continuationPoint;
  if (added.length || next.ordinal - old.ordinal !== (partial ? 2 : 1)) return;
  if (partial || p.continuationPoint) {
    const point = p.continuationPoint;
    if (
      !partial ||
      !record(point) ||
      point.messageId !== partial.id ||
      typeof point.publicTail !== 'string' ||
      !point.publicTail ||
      !String(partial.text).endsWith(point.publicTail)
    )
      return;
    // The exact interrupted answer is already the immediately preceding
    // assistant message. Do not duplicate its untrusted text under the
    // user role. Only the host's complete 480-code-point tail qualifies.
    if (
      Object.keys(point).length === 2 &&
      point.publicTail.length >= 480 &&
      point.publicTail.length <= 960 &&
      !/\p{Surrogate}/u.test(point.publicTail) &&
      Array.from(point.publicTail).length === 480
    )
      continuationPoint = {
        messageId: point.messageId,
        publicTail: { from: 'preceding assistant message', lastCodePoints: 480 },
      };
  }
  const frontier = p.untrustedFrontierProposal;
  if (
    frontier &&
    !same(frontier, old.p.untrustedFrontierProposal) &&
    !(
      record(frontier) &&
      frontier.sourceMessageId === first.id &&
      frontier.summary === 'Continue the current work.' &&
      empty(frontier.nextSteps) &&
      empty(frontier.unresolved) &&
      Object.keys(frontier).length === 4
    )
  )
    delta.untrustedFrontierProposal = frontier;
  if (p.codingCheckpoint && !same(p.codingCheckpoint, old.p.codingCheckpoint))
    delta.codingCheckpoint = chatCheckpoint(p.codingCheckpoint);
  return { delta, partial, continuationPoint };
}
