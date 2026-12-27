import { createHash } from 'node:crypto';
import { alternatePaths } from './coding-module-paths.js';
import { moduleLinks } from './coding-module-links.js';
import { codingReview, reviewExtension } from './coding-diagnostics.js';
import { objectMembers } from './coding-object-members.js';
import { stateLinks } from './coding-state-links.js';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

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

function inspection(
  edit: RecordValue,
  reads: FileRead[],
  observations: unknown[],
  ws: RecordValue,
  repeated: boolean,
  recalled: unknown,
  codingChat: boolean,
) {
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
  if (!readable) return;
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
  const fresh =
    checked.size === readable && (checkMembers || files.length + other.size > 1)
      ? linkable([...files, ...other.values()], reads, observations, ws, recalled, edit)
      : undefined;
  const selection = fresh && fresh.paths.size > 1 ? fresh : undefined;
  const direct = ws.writeScope === 'PROJECT_DIRECTORY';
  const modules = selection && moduleLinks(selection.paths, changed, selection.visible, direct);
  const links = modules && stateLinks(modules.eligible, direct);
  for (const { row, path, text } of reviewOrder(files, other, modules?.sites)) {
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
  const missingExport = !diagnostics.length && !reviews.length && !deleted && modules?.missing();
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
        ...(codingChat && linked.sumLine &&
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
function repetitions(reads: FileRead[]) {
  const seen = new Map<string, number>();
  const requests = new Set<string>();
  let repeatedReads = 0,
    repeatedResults = 0;
  for (const { row } of reads) {
    if (
      row.recalled === true ||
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
  return { repeatedReads, repeatedResults };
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
  const repeats = repetitions(reads);
  const coverage =
    record(edit) && bound(edit, packet, ws)
      ? inspection(
          edit,
          reads,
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
      next: 'Respect read-only requests. For requested changes, keep each tool call small. Write code directly in edits. Use the latest revision for each dependent file and check their shared contract.',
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
        next: `Read-back confirms contents only. Run permitted tests or trace a concrete example from projectToolObservations[${index}] (snapshot) across files. Combine boundary cases, failure and retry. Avoid unchanged rereads. Label static review. Report passes only for tested revisions.`,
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
          ? 'Read-back confirms contents only. Run permitted tests or trace a concrete example through two operations on shared state, including boundaries, failure and retry. Fix confirmed defects without unchanged rereads. Label static review. Claim a pass only with matching test evidence for this revision.'
          : 'Only some files in the latest edit have a complete matching read. Check missing evidence as needed. File contents alone cannot establish correctness.',
  };
}
