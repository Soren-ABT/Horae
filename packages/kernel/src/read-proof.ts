import { createHash } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ProjectManifestSchema,
  ProjectToolCallSchema,
  ProjectToolResultSchema,
  projectEntry,
  type ProjectEntry,
} from '../../contracts/src/project.js';
import {
  WorkspaceToolCallSchema,
  WorkspaceToolResultSchema,
  WORKSPACE_LIMITS,
} from '../../contracts/src/workspace.js';
import {
  WorkspaceToolReceiptSchema,
  ProjectToolReceiptSchema,
  type UserMessageRecord,
  type UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { RootTurnContextData } from './root-turn-context.js';
import type { FileRequirements } from './file-requirements.js';
import { requestedRead, RequestedReadSchema, type RequestedRead } from './read-request.js';
import { issuedReadProgress } from './native-tool-proposal.js';

type Artifacts = Pick<ArtifactStore, 'read'>;
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function checkedJson(artifacts: Artifacts, hash: string, max: number) {
  const bytes = artifacts.read(hash, max);
  if (digest(bytes) !== hash) throw new Error('READ_PROOF_MISMATCH');
  return JSON.parse(bytes.toString('utf8'));
}

// Every range must refer to the same file bytes. Overlap is harmless, a
// gap is not. Observations, previous answers and model-supplied hashes do
// not prove that the read was executed.
function verifiedRange(artifacts: Artifacts, r: UserToolRequest, entry: ProjectEntry) {
  const workspace = r.call.name === 'workspace.read';
  if (r.call.name !== 'workspace.read' && r.call.name !== 'project.read') return;
  if (
    r.state !== 'SUCCEEDED' ||
    r.resultStatus !== 'OK' ||
    !r.attemptId ||
    !r.receiptArtifactHash ||
    !r.resultArtifactHash ||
    r.call.arguments.path !== entry.path ||
    digest(canonicalJson(r.call)) !== r.argsHash
  )
    return;
  const raw = checkedJson(artifacts, r.receiptArtifactHash, 8192);
  if (workspace) {
    WorkspaceToolCallSchema.parse(r.call);
    const proof = WorkspaceToolReceiptSchema.parse(raw);
    if (proof.workspaceId !== r.workspaceId || proof.revisionHash !== r.revisionHash) return;
  } else {
    ProjectToolCallSchema.parse(r.call);
    ProjectToolReceiptSchema.parse(raw);
  }
  if (
    raw.requestId !== r.id ||
    raw.attemptId !== r.attemptId ||
    raw.argsHash !== r.argsHash ||
    raw.manifestHash !== r.manifestHash ||
    raw.snapshotId !== r.snapshotId ||
    raw.resultArtifactHash !== r.resultArtifactHash
  )
    return;
  const result = checkedJson(artifacts, r.resultArtifactHash, 32768);
  if (workspace) {
    WorkspaceToolResultSchema.parse(result);
    if (result.workspaceId !== r.workspaceId || result.revisionHash !== r.revisionHash) return;
  } else ProjectToolResultSchema.parse(result);
  const { payload, sourceRefs } = result,
    source = sourceRefs[0];
  if (
    result.status !== 'OK' ||
    result.snapshotId !== r.snapshotId ||
    result.manifestHash !== r.manifestHash ||
    payload.kind !== 'read' ||
    payload.path !== entry.path ||
    sourceRefs.length !== 1 ||
    source.path !== entry.path ||
    source.artifactHash !== entry.artifactHash ||
    source.offsetBytes !== payload.offsetBytes ||
    source.lengthBytes !== payload.bytesRead ||
    r.call.arguments.offsetBytes !== payload.offsetBytes ||
    payload.bytesRead > r.call.arguments.maxBytes ||
    Buffer.byteLength(payload.text) !== payload.bytesRead
  )
    return;
  const end = payload.offsetBytes + payload.bytesRead;
  if (
    end > entry.size ||
    result.truncated !== end < entry.size ||
    result.nextCursor !== null ||
    result.nextOffsetBytes !== (end < entry.size ? end : null) ||
    (entry.size > 0 && payload.bytesRead === 0)
  )
    return;
  return { start: payload.offsetBytes as number, end: end as number, text: payload.text as string };
}

export function readCoverage(
  artifacts: Artifacts,
  entry: ProjectEntry,
  requests: UserToolRequest[],
) {
  const ranges = [];
  for (const r of requests) {
    try {
      const range = verifiedRange(artifacts, r, entry);
      if (range) ranges.push(range);
    } catch {
      // Corrupt and incomplete receipts provide no coverage.
    }
  }
  const content = createHash('sha256');
  let offset = 0;
  for (const page of ranges.sort((a, b) => a.start - b.start)) {
    if (page.start > offset) break;
    if (page.end <= offset) continue;
    content.update(Buffer.from(page.text).subarray(offset - page.start));
    offset = page.end;
  }
  const complete = ranges.length > 0 && offset === entry.size;
  const confirmed = complete && content.digest('hex') === entry.artifactHash;
  return { confirmed, offset: complete && !confirmed ? 0 : offset };
}

export function activeRead(
  task: Task,
  goal: string,
  messages: UserMessageRecord[],
  artifacts: Artifacts,
) {
  const user = messages.filter((m) => m.role === 'user').sort((a, b) => b.sequence - a.sequence)[0];
  if (!user) return requestedRead(goal);
  if (
    user.taskId !== task.id ||
    user.inputVersion !== task.inputVersion ||
    user.contractVersion !== task.contractVersion
  )
    return;
  return requestedRead(artifacts.read(user.artifactHash).toString('utf8'));
}

export function turnRequestedRead(
  data: RootTurnContextData,
  messages: UserMessageRecord[],
  artifacts: Artifacts,
  visible: (r: UserToolRequest) => boolean,
): RequestedRead | undefined {
  const { task, root, workspace, workspaceRevision, capabilities, grant } = data;
  if (data.reasoning || data.autoResponse) return;
  const intent = activeRead(task, root.goal, messages, artifacts);
  if (!intent) return;
  const fromWorkspace =
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion &&
    workspaceRevision?.workspaceId === workspace.id &&
    workspaceRevision.sequence === workspace.sequence &&
    capabilities.allowedTools.includes('workspace.read');
  const fromProject =
    grant?.state === 'ACTIVE' && capabilities.allowedTools.includes('project.read');
  const tool = fromWorkspace
    ? ('workspace.read' as const)
    : fromProject
      ? ('project.read' as const)
      : null;
  const base = { ...intent, tool, offsetBytes: 0 };
  if (!tool) return { ...base, state: 'unavailable' };
  const requests = data.ledger
    .tools()
    .filter(
      (r) =>
        r.taskId === task.id &&
        r.inputVersion === task.inputVersion &&
        r.contractVersion === task.contractVersion &&
        r.authorizationVersion === task.authorizationVersion &&
        ((fromWorkspace && r.call.name === 'workspace.read' && r.workspaceId === workspace!.id) ||
          (fromProject &&
            r.call.name === 'project.read' &&
            r.manifestHash === grant!.manifestHash &&
            r.snapshotId === grant!.snapshotId)) &&
        r.call.arguments.path === intent.path,
    );
  if (!requests.length) return { ...base, state: 'pending' };
  const pending = requests.some((r) => r.state !== 'SUCCEEDED' || r.resultStatus !== 'OK');
  const current = fromWorkspace ? workspaceRevision!.project.manifestHash : grant!.manifestHash;
  const manifest = ProjectManifestSchema.parse(
    JSON.parse(artifacts.read(current).toString('utf8')),
  );
  const entry = projectEntry(manifest, intent.path);
  if (!entry) return { ...base, state: 'failed' };
  const proof = readCoverage(artifacts, entry, requests.filter(visible));
  if (proof.confirmed)
    return {
      ...base,
      state: 'confirmed',
      offsetBytes: entry.size,
      ...(intent.copyTo && { sourceHash: entry.artifactHash }),
    };
  return {
    ...base,
    state: pending ? 'failed' : proof.offset ? 'partial' : 'pending',
    offsetBytes: proof.offset,
  };
}

export function issuedRead(prompt?: string) {
  return RequestedReadSchema.safeParse(issuedReadProgress(prompt)).data;
}

// Only an issued, fully read source can add a copy constraint. The plaintext
// is ephemeral and is never included in the checklist or an approval.
export function copyRequirement<T extends FileRequirements>(
  intent: T,
  read: RequestedRead | undefined,
  artifacts: Artifacts,
): T {
  if (
    !read?.sourceHash ||
    !read.copyTo ||
    read.state !== 'confirmed' ||
    intent.paths.length !== 1 ||
    intent.paths[0] !== read.copyTo ||
    intent.expected
  )
    return intent;
  const expected = read.sourceHash;
  if (read.offsetBytes > WORKSPACE_LIMITS.writtenBytes) return { ...intent, expected };
  const bytes = artifacts.read(expected, WORKSPACE_LIMITS.writtenBytes);
  if (bytes.length !== read.offsetBytes || digest(bytes) !== expected)
    throw new Error('READ_SOURCE_MISMATCH');
  return { ...intent, expected, exactText: bytes.toString('utf8') };
}
