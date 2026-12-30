import { createHash } from 'node:crypto';
import { alternatePaths } from './coding-module-paths.js';
import { moduleLinks } from './coding-module-links.js';
import { codingReview, observeModule, reviewExtension } from './coding-diagnostics.js';
import { objectMembers } from './coding-object-members.js';
import { stateLinks } from './coding-state-links.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

const beforeFirstEdit =
  'Respect read-only requests. For requested changes, keep each tool call small. Write code directly in edits. Use the latest revision for each dependent file and check their shared contract.';
const completeRead =
  'Read-back confirms contents only. Run permitted tests or trace a concrete example through two operations on shared state, including boundaries, failure and retry. Fix confirmed defects without unchanged rereads. Label static review. Claim a pass only with matching test evidence for this revision.';
const snapshotExample = (index: number) =>
  `Read-back confirms contents only. Run permitted tests or trace a concrete example from projectToolObservations[${index}] (snapshot) across files. Combine boundary cases, failure and retry. Avoid unchanged rereads. Label static review. Report passes only for tested revisions.`;

// The version stays on the stored checkpoint. Omit it from the model copy
// only for these two exact, advisory-only shapes. Reviews, partial results,
// repeated reads and multi-file checkpoints retain their complete metadata.
export function chatCheckpoint(value: unknown) {
  if (
    !record(value) ||
    value.format !== 'workspace-progress-v1' ||
    value.authority !== 'guidance-only' ||
    typeof value.next !== 'string'
  )
    return value;
  const { format: _, ...fields } = value;
  if (Object.keys(fields).length === 2 && value.next === beforeFirstEdit)
    return {
      ...fields,
      next: 'Respect read-only. For requested changes use small calls, one purpose sentence and code in edits. Pin dependent files to latest revision. Check shared contracts.',
    };
  if (
    Object.keys(fields).length !== 5 ||
    value.changedFilesInLatestEdit !== 1 ||
    value.matchingWholeFiles !== 1 ||
    value.repeatedReads !== 0
  )
    return value;
  if (value.next === completeRead)
    return {
      ...fields,
      next: 'Read-back confirms contents only. Run permitted tests or privately trace two operations sharing state through boundaries, failure and retry. Fix confirmed defects. Reuse unchanged reads. Label static review. Claim passes only for tested revisions.',
    };
  const match = /projectToolObservations\[(\d{1,6})\]/.exec(value.next);
  if (!match || value.next !== snapshotExample(Number(match[1]))) return value;
  const index = match[1];
  return {
    ...fields,
    next: `Read-back confirms contents only. Run permitted tests or trace projectToolObservations[${index}] (snapshot) across files, boundaries, failure and retry. Reuse unchanged reads. Label static review. Claim passes only for tested revisions.`,
  };
}

// A complete read at offset zero covers the entire immutable source.
// Preserve compact rows without source metadata. When present, both
// fields must agree with the bytes before review or read reuse.
function readSourceMatches(result: RecordValue, payload: RecordValue) {
  if (payload.kind !== 'read' || payload.offsetBytes !== 0) return true;
  if (!('sourceRefs' in result) && !('scannedBytes' in result)) return true;
  const refs = result.sourceRefs;
  const ref = Array.isArray(refs) && refs.length === 1 ? refs[0] : undefined;
  return (
    record(ref) &&
    ref.path === payload.path &&
    ref.offsetBytes === 0 &&
    ref.lengthBytes === payload.bytesRead &&
    result.scannedBytes === payload.bytesRead &&
    typeof payload.text === 'string' &&
    !/[\0\p{Surrogate}]/u.test(payload.text) &&
    ref.artifactHash === createHash('sha256').update(payload.text).digest('hex')
  );
}

// Verify the complete observation before counting a read as an inspection.
export function verifiedPayload(row: RecordValue) {
  if (
    typeof row.content !== 'string' ||
    createHash('sha256').update(row.content).digest('hex') !== row.resultArtifactHash
  )
    return;
  try {
    const value: unknown = JSON.parse(row.content);
    if (
      record(value) &&
      value.workspaceId === row.workspaceId &&
      value.revisionHash === row.revisionHash &&
      value.snapshotId === row.snapshotId &&
      value.manifestHash === row.manifestHash &&
      value.status === 'OK' &&
      value.truncated === false &&
      value.nextOffsetBytes === null &&
      value.nextCursor === null &&
      record(value.payload) &&
      readSourceMatches(value, value.payload)
    )
      return value.payload;
  } catch {
    // A missing or shortened observation provides no coverage.
  }
}

type FileRead = { row: RecordValue; path: string; text: string };

// Limit linking to complete, distinct observations. Count identities and
// compare text in one pass even when there are many possible companions.
function linkable(
  files: FileRead[],
  reads: FileRead[],
  observations: unknown[],
  ws: RecordValue,
  recalled: unknown,
  edit: RecordValue,
) {
  if (recalled !== undefined && !Array.isArray(recalled)) return;
  const counts = new Map<string, number>();
  // A packet-level recall is not a fresh read, even if the row flag
  // was lost. Count its identity as already occupied.
  for (const id of recalled ?? []) {
    if (typeof id !== 'string') return;
    counts.set(id, 1);
  }
  for (const r of observations)
    if (record(r) && typeof r.requestId === 'string')
      counts.set(r.requestId, (counts.get(r.requestId) ?? 0) + 1);
  const contents = new Map<string, string | null>();
  for (const { row, path, text } of reads) {
    if (row.name !== 'workspace.read') continue;
    if (!contents.has(path)) contents.set(path, text);
    else if (contents.get(path) !== text) contents.set(path, null);
  }
  const paths = new Set<string>();
  for (const { row, path, text } of files)
    if (
      typeof row.requestId === 'string' &&
      row.requestId &&
      counts.get(row.requestId) === 1 &&
      contents.get(path) === text &&
      (row.recalled === false || row.recalled === undefined) &&
      !('contentReference' in row) &&
      row.snapshotId === ws.snapshotId &&
      row.manifestHash === ws.manifestHash
    )
      paths.add(path);
  if (paths.size < 2) return { paths, visible: [...paths] };
  const visible = [...contents.keys()];
  // Names from a current listing or page may rule out a unique TS edge.
  // They can never create an edge, a review slot or a successful read.
  if ([...paths].some((p) => /\.[cm]?tsx?$/i.test(p))) {
    const complete = new Set(reads.map((r) => r.row));
    for (const row of observations) {
      if (
        record(row) &&
        !complete.has(row) &&
        typeof row.requestId === 'string' &&
        row.requestId &&
        counts.get(row.requestId) === 1
      )
        visible.push(...alternatePaths(row, edit, ws));
    }
  }
  return { paths, visible };
}

// Visiting the edited files first seeds sites without a second syntax pass.
// Spend remaining slots on their direct dependencies before unrelated reads.
function* reviewOrder(
  files: FileRead[],
  others: ReadonlyMap<string, FileRead>,
  sites?: ReadonlyMap<string, unknown>,
) {
  yield* files;
  const paths = [...others.keys()].sort();
  if (sites?.size) paths.sort((a, b) => Number(sites.has(b)) - Number(sites.has(a)));
  for (const path of paths.slice(0, 4 - files.length)) yield others.get(path)!;
}

// Keep the four full review slots. A short local ESM graph can also use
// the remaining files for binding resolution, within one normal file's
// byte budget. Never widen the edit coverage or replace a prior finding.
function smallModuleSet(reads: FileRead[]) {
  const files = reads.filter(({ row }) => row.name === 'workspace.read');
  if (
    files.length <= 4 ||
    files.length > 8 ||
    files.some(({ path, row }) => !path.endsWith('.mjs') || row.recalled !== false) ||
    new Set(files.map((f) => f.path)).size !== files.length ||
    files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) > 32768
  )
    return;
  return files;
}

function additionalLinks(
  modules: ReturnType<typeof moduleLinks>,
  extra: Set<FileRead>,
  observations: unknown[],
) {
  if (!extra.size) return;
  for (const { row, path, text } of extra)
    observeModule(
      path,
      text,
      modules.file(observations.indexOf(row), path, () => {}),
    );
  return modules.missing();
}

function verifiedChanges(edit: RecordValue) {
  const change = verifiedPayload(edit);
  if (
    change?.kind !== 'edit' ||
    change.nextRevisionHash !== edit.resultRevisionHash ||
    !Array.isArray(change.changes) ||
    !change.changes.length
  )
    return;
  const changed = new Map<string, string | null>();
  let deleted = 0;
  for (const entry of change.changes) {
    if (
      !record(entry) ||
      typeof entry.path !== 'string' ||
      (!digest(entry.afterHash) && !(entry.afterHash === null && digest(entry.beforeHash))) ||
      changed.has(entry.path)
    )
      return;
    if (entry.afterHash === null) deleted++;
    changed.set(entry.path, entry.afterHash);
  }
  const readable = changed.size - deleted;
  if (readable) return { changed, deleted, readable };
}

function inspection(
  edit: RecordValue,
  reads: FileRead[],
  observations: unknown[],
  ws: RecordValue,
  repeated: boolean,
  recalled: unknown,
  codingChat: boolean,
) {
  const change = verifiedChanges(edit);
  if (!change) return;
  const { changed, deleted, readable } = change;
  const checked = new Set<string>();
  const diagnostics = [];
  const candidates = new Map<string, FileRead>();
  for (const read of reads) {
    const { row, path, text } = read;
    if (row.name !== 'workspace.read' || !changed.has(path)) continue;
    if (checked.has(path) || createHash('sha256').update(text).digest('hex') !== changed.get(path))
      continue;
    checked.add(path);
    if (reviewExtension(path, text)) candidates.set(path, read);
  }
  // Charge only supported, bounded files. Receipt order keeps the diagnostic
  // sample stable under permutations of the read requests, including deletes.
  const files = [...changed.keys()].flatMap((path) => candidates.get(path) ?? []).slice(0, 4);
  // An edit can span several requests. Inspect other current workspace reads
  // only after the last write was fully read back. They are not evidence of
  // a prior write and cannot change the numerator or denominator above.
  const other = new Map<string, FileRead>();
  if (checked.size === readable && files.length < 4) {
    for (const read of reads)
      if (
        read.row.name === 'workspace.read' &&
        !changed.has(read.path) &&
        reviewExtension(read.path, read.text)
      )
        other.set(read.path, read);
  }
  const reviews = [];
  let members: ({ i: number } & NonNullable<ReturnType<typeof objectMembers>>) | undefined;
  let dependency;
  const checkMembers = codingChat && !deleted && !repeated && files.length > 0;
  const bundle = !deleted && !repeated ? smallModuleSet(reads) : undefined;
  const fresh =
    checked.size === readable && (checkMembers || files.length + other.size > 1)
      ? linkable(bundle ?? [...files, ...other.values()], reads, observations, ws, recalled, edit)
      : undefined;
  const selection = fresh && fresh.paths.size > 1 ? fresh : undefined;
  const extra = new Set(bundle?.length === selection?.paths.size ? bundle : undefined);
  const direct = ws.writeScope === 'PROJECT_DIRECTORY';
  const modules = selection && moduleLinks(selection.paths, changed, selection.visible, direct);
  const links = modules && stateLinks(modules.eligible, direct);
  for (const file of reviewOrder(files, other, modules?.sites)) {
    extra.delete(file);
    const { row, path, text } = file;
    const i = observations.indexOf(row);
    const watch = selection?.paths.has(path) && links?.file(i, path, changed.has(path));
    const observe = watch && modules ? modules.file(i, path, watch) : undefined;
    const review = codingReview(path, text, (t, source, checker) => {
      observe?.(t, source, checker);
      // Preserve every stronger finding. A low-priority prompt about dynamic
      // initialization only applies to a fresh, complete edited file.
      if (
        checkMembers &&
        !members &&
        changed.has(path) &&
        row.recalled === false &&
        fresh?.paths.has(path)
      ) {
        const hint = objectMembers(t, source, checker);
        if (hint) members = { i, ...hint };
      }
    });
    if (review?.issue && changed.has(path))
      diagnostics.push({ changeIndex: [...changed.keys()].indexOf(path), ...review.issue });
    // The first files are the verified edits. An imported read-back has its
    // own observation index and cannot be addressed by a change index.
    const site = review?.issue && !changed.has(path) && modules?.sites.get(path);
    if (site) dependency ??= { i, ...site, ...review.issue };
    if (review?.risk && checked.size === readable) {
      const { kind, line, failureLine } = review.risk;
      reviews.push({
        i,
        writeLine: line,
        ...(kind === 'state-across-iterations'
          ? { nextIterationRisk: failureLine }
          : { failureRisk: failureLine }),
      });
    }
  }
  const linked = diagnostics.length ? undefined : links?.first();
  // A repeat has room for one actionable location. Preserve a direct
  // finding there. Otherwise the call edge may accompany two local risks.
  if (linked && (!repeated || !reviews.length)) {
    const { i, writeLine, caller, callLine, failureLine } = linked;
    reviews.unshift({ i, writeLine, caller, callLine, failureLine });
  }
  const missing = !diagnostics.length && !reviews.length && links?.missing();
  if (missing) reviews.push(missing);
  // Keep existing review signals. A single, deterministic import site
  // replaces only the generic guidance about checking complete read-backs.
  if (dependency && !reviews.length) reviews.push(dependency);
  // Indirect star checks may only replace generic guidance.
  const missingExport =
    !diagnostics.length &&
    !reviews.length &&
    !deleted &&
    modules &&
    (modules.missing(!members) ?? (!members && additionalLinks(modules, extra, observations)));
  if (missingExport) reviews.push(missingExport);
  if (members && !diagnostics.length && !reviews.length) reviews.push(members);
  return {
    changedFilesInLatestEdit: readable,
    ...(deleted && { deletedFilesExcluded: deleted }),
    matchingWholeFiles: checked.size,
    ...(diagnostics.length && { diagnostics }),
    ...(!diagnostics.length && reviews.length && { reviews }),
    ...(!repeated &&
      linked?.skippedUpdate && {
        skippedUpdate: linked.skippedUpdate,
        ...(codingChat &&
          linked.sumLine &&
          reviews
            .slice(0, 3)
            .some(
              (r) => r.i === linked.i && 'failureRisk' in r && r.writeLine === linked.sumLine,
            ) && { endSum: true }),
      }),
  };
}

// Count currently visible duplicate results independently of edit coverage.
// A reread of a dependency can loop even when the latest edit touched another file.
function summarizeReads(reads: FileRead[], recalled: unknown) {
  const ids = Array.isArray(recalled) ? new Set(recalled) : undefined;
  const copies = new Set<FileRead>();
  const seen = new Map<string, number>();
  const requests = new Set<string>();
  let repeatedReads = 0,
    repeatedResults = 0;
  for (const read of reads) {
    const { row } = read;
    if (row.recalled === true || ids?.has(row.requestId)) {
      copies.add(read);
      continue;
    }
    if (
      (row.recalled !== undefined && row.recalled !== false) ||
      'contentReference' in row ||
      typeof row.requestId !== 'string' ||
      !row.requestId ||
      requests.has(row.requestId) ||
      typeof row.resultArtifactHash !== 'string'
    )
      continue;
    requests.add(row.requestId);
    const count = seen.get(row.resultArtifactHash) ?? 0;
    if (count > 0) repeatedReads++;
    if (count === 1) repeatedResults++;
    seen.set(row.resultArtifactHash, count + 1);
  }
  // An identical recall can otherwise displace the first edited-file read
  // or the last dependency read. Keep the original indices, lone recalls,
  // and conflicting bytes so they still prevent an ambiguous link.
  const reviewReads = copies.size
    ? reads.filter((read) => !copies.has(read) || !seen.has(String(read.row.resultArtifactHash)))
    : reads;
  return { reviewReads, repeats: { repeatedReads, repeatedResults } };
}

function bound(row: RecordValue, packet: RecordValue, ws: RecordValue) {
  if (
    row.status !== 'OK' ||
    row.authority !== 'untrusted-source-evidence' ||
    row.currentVersion !== true ||
    row.contractVersion !== packet.contractVersion ||
    row.inputVersion !== packet.inputVersion ||
    row.authorizationVersion !== ws.authorizationVersion ||
    !digest(row.receiptArtifactHash) ||
    !digest(row.resultArtifactHash)
  )
    return false;
  if (row.name !== 'project.read')
    return (
      row.workspaceId === ws.id &&
      row.resultRevisionHash === ws.revisionHash &&
      (row.name === 'workspace.edit' ||
        (row.name === 'workspace.read' &&
          row.revisionHash === ws.revisionHash &&
          (!('snapshotId' in ws) || row.snapshotId === ws.snapshotId) &&
          (!('manifestHash' in ws) || row.manifestHash === ws.manifestHash)))
    );
  const snapshot = packet.projectSnapshotAccess;
  return (
    record(snapshot) &&
    snapshot.state === 'ACTIVE' &&
    (!('allowedTools' in snapshot) ||
      (Array.isArray(snapshot.allowedTools) && snapshot.allowedTools.includes(row.name))) &&
    snapshot.authorizationVersion === ws.authorizationVersion &&
    digest(snapshot.manifestHash) &&
    typeof snapshot.snapshotId === 'string' &&
    row.manifestHash === snapshot.manifestHash &&
    row.snapshotId === snapshot.snapshotId &&
    row.workspaceId === undefined &&
    row.revisionHash === undefined
  );
}

// Byte integrity alone is insufficient for current-version inspection.
// Compressed aliases need their own authority and version checks even when
// another row already established the identity of their complete payload.
export { bound as observationBound };

// Historical display can compare an old receipt without granting it currency.
export function completeFilePayload(row: RecordValue) {
  const page = verifiedPayload(row);
  if (
    page?.kind === 'read' &&
    page.offsetBytes === 0 &&
    typeof page.path === 'string' &&
    typeof page.text === 'string' &&
    Buffer.byteLength(page.text) === page.bytesRead
  )
    return { path: page.path, text: page.text };
}

export function verifiedWholeFiles(packet: RecordValue, rows: unknown[], ws: RecordValue) {
  const files: FileRead[] = [];
  for (const r of rows) {
    if (
      !record(r) ||
      (r.name !== 'workspace.read' && r.name !== 'project.read') ||
      !bound(r, packet, ws)
    )
      continue;
    const page = completeFilePayload(r);
    if (page) files.push({ row: r, ...page });
  }
  return files;
}

// A visible snapshot test can supply an example for a static walk-through.
// It cannot establish that the workspace implementation passes that test.
function exampleIndex(packet: RecordValue, rows: unknown[], reads: FileRead[], ws: RecordValue) {
  const files = new Set(reads.filter((r) => r.row.name === 'workspace.read').map((r) => r.path));
  if (files.size < 2) return;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!record(row) || row.name !== 'project.read' || 'contentReference' in row) continue;
    const [example] = verifiedWholeFiles(packet, [row], ws);
    if (
      example &&
      !files.has(example.path) &&
      /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.(?:go|py))$/i.test(
        example.path,
      )
    )
      return i;
  }
}

function exportReview(kind: string) {
  if (kind === 'circular-export')
    return 'Static review. Check the circular export from projectToolObservations[caller] to [i] at this line and column. Trace the name to a local declaration.';
  if (kind === 'conflicting-star-exports')
    return 'Static review. The binding at this line and column in projectToolObservations[caller] has conflicting star exports in [i]. Check both declarations and choose the intended binding. Reuse reads.';
}

/** A transient, model-facing summary. No file bytes, paths, or free-form tool text
 * become instructions. This does not establish acceptance, delivery, or a new grant. */
export function codingCheckpoint(packet: RecordValue, codingChat = false) {
  const ws = packet.workspaceAccess;
  if (
    packet.mode !== 'coding' ||
    !record(packet.rootAuthority) ||
    !record(ws) ||
    ws.state !== 'ACTIVE' ||
    !digest(ws.revisionHash) ||
    typeof ws.id !== 'string' ||
    !Number.isSafeInteger(ws.authorizationVersion) ||
    !Number.isSafeInteger(packet.inputVersion) ||
    !Number.isSafeInteger(packet.contractVersion) ||
    !Array.isArray(ws.allowedTools) ||
    !ws.allowedTools.includes('workspace.edit') ||
    !ws.allowedTools.includes('workspace.read') ||
    !Array.isArray(packet.projectToolObservations)
  )
    return;
  const summary = { format: 'workspace-progress-v1', authority: 'guidance-only' };
  const observations = packet.projectToolObservations;
  const last = observations.at(-1);
  if (!record(last) || last.status !== 'OK') return;
  const boundary = observations.findLastIndex((r) => record(r) && r.name === 'workspace.edit');
  const edit = observations[boundary];
  const reads = verifiedWholeFiles(packet, observations.slice(boundary + 1), ws);
  const { reviewReads, repeats } = summarizeReads(reads, packet.recalledToolRequestIds);
  const coverage =
    record(edit) && bound(edit, packet, ws)
      ? inspection(
          edit,
          reviewReads,
          observations,
          ws,
          !!repeats.repeatedReads,
          packet.recalledToolRequestIds,
          codingChat,
        )
      : undefined;
  if (coverage?.diagnostics?.length)
    return {
      ...summary,
      ...coverage,
      ...repeats,
      next: 'Static review found possible errors in read-back files. Inspect the latest edit changes by zero-based index at the indicated one-based line and column. Correct confirmed defects within scope. This is not an executed test.',
    };
  if (coverage?.reviews?.length) {
    const { reviews, endSum, ...counts } = coverage;
    const first = reviews[0]!;
    if ('importLine' in first && (repeats.repeatedReads || coverage.deletedFilesExcluded)) {
      const { i, kind, line, column } = first;
      return {
        ...summary,
        ...counts,
        ...(repeats.repeatedReads ? repeats : { repeatedReads: 0 }),
        reviews: [{ i, kind, line, column }],
        next: coverage.deletedFilesExcluded
          ? 'Static check. Verify deletions and imported [i].'
          : 'Reuse reads. Inspect imported [i] within scope. Static only.',
      };
    }
    const reviewed = {
      ...summary,
      ...counts,
      ...(!endSum && (repeats.repeatedReads ? repeats : { repeatedReads: 0 })),
      reviews: reviews.slice(0, repeats.repeatedReads ? 1 : 'failureLine' in first ? 3 : 2),
    };
    if ('objectLine' in first)
      return {
        ...reviewed,
        next: 'Static review. Check who initializes the called and returned members in projectToolObservations[i], including aliases. Run permitted tests.',
      };
    if (endSum)
      return { ...reviewed, next: 'Trace skips, rollback and retry. Adding absolute ends?' };
    const next = 'kind' in first && exportReview(first.kind);
    if (next) return { ...reviewed, next };
    if (coverage.skippedUpdate)
      return { ...reviewed, next: 'Trace caller skips, rollback and retry.' };
    return {
      ...reviewed,
      next:
        'kind' in first && first.kind === 'missing-export'
          ? repeats.repeatedReads
            ? 'Static. Check [caller] binding against [i] exports. Reuse reads.'
            : 'Static review. Check the binding at the indicated line and column in projectToolObservations[caller] against exports of [i].'
          : 'importLine' in reviews[0]!
            ? 'Static review. projectToolObservations[caller] imports [i]. Check [i] at one-based line and column. Verify scope.'
            : 'classLine' in reviews[0]!
              ? 'Reuse reads. Static check: method called in projectToolObservations[caller] appears absent from [i]. Verify both files.'
              : 'caller' in reviews[0]!
                ? repeats.repeatedReads
                  ? 'Reuse reads. Check i on caller failure and retry.'
                  : 'Static check: projectToolObservations[caller] may throw after [i] writes. Trace rollback and retry.'
                : repeats.repeatedReads
                  ? 'Reuse reads. Trace failure and retry at projectToolObservations[i]. Static only. Verify if allowed.'
                  : 'Static review only. Check projectToolObservations[i] (zero-based i). Trace a visible test across files. Check skipped updates, failure, rollback and retry. Run permitted tests. Report verified outcomes.',
    };
  }
  if (repeats.repeatedReads) {
    const partial = coverage && coverage.matchingWholeFiles < coverage.changedFilesInLatestEdit;
    return {
      ...summary,
      ...coverage,
      ...repeats,
      next:
        (partial && coverage.matchingWholeFiles
          ? 'Only some files in the latest edit have a complete matching read. '
          : '') +
        'Distinct requests returned identical reads. Reuse them. Check gaps or make a small authorized edit. Verify behavior separately. Snapshot reads cannot verify workspace edits.',
    };
  }
  if (!edit) {
    const paths = new Set(reads.filter((r) => r.row.name === 'project.read').map((r) => r.path));
    if (paths.size < 2) return;
    return {
      ...summary,
      next: beforeFirstEdit,
    };
  }
  if (!coverage?.matchingWholeFiles) return;
  if (
    !coverage.deletedFilesExcluded &&
    coverage.matchingWholeFiles === coverage.changedFilesInLatestEdit
  ) {
    const index = exampleIndex(packet, observations, reads, ws);
    if (index !== undefined)
      return {
        ...summary,
        ...coverage,
        repeatedReads: 0,
        next: snapshotExample(index),
      };
  }
  return {
    ...summary,
    ...coverage,
    repeatedReads: 0,
    next:
      coverage.deletedFilesExcluded &&
      coverage.matchingWholeFiles === coverage.changedFilesInLatestEdit
        ? 'All remaining files in this edit match complete reads. Deleted files are excluded. Verify deletions and behavior separately. Static review does not establish test results.'
        : coverage.matchingWholeFiles === coverage.changedFilesInLatestEdit
          ? completeRead
          : 'Only some files in the latest edit have a complete matching read. Check missing evidence as needed. File contents alone cannot establish correctness.',
  };
}
