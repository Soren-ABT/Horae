import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import {
  canonicalJson,
  type ModelExecutionRecord,
  type Task,
} from '../packages/contracts/src/index.js';
import type { RealModelBinding } from '../packages/contracts/src/model-execution.js';
import {
  nativeToolWireName,
  type NativeCompletion,
} from '../packages/providers/src/native-conversation.js';
import type { RuntimeContextView } from '../packages/contracts/src/context-runtime.js';
import { createCallProfile, type PriceProfile } from '../packages/contracts/src/pricing.js';
import { runtimeContextViewRetention } from '../packages/kernel/src/retention-user-context.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import { NativeSessionAuthority } from '../packages/kernel/src/native-session.js';
import { historicalProtocolProjection } from '../packages/kernel/src/native-agent-md-history.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { userToolContextSchema } from '../packages/kernel/src/user-context.js';
import {
  COMPACTION_LIMITS,
  CompactionAuthority,
  compactionCoverage,
  compactionRestore,
  degradedCompactionText,
  deterministicCompactionProvider,
  pruneToolResult,
  type CompactionInput,
  type CompactionProvider,
  type CompactionRecord,
  type CompactionSource,
  type CompactionText,
} from '../packages/kernel/src/compaction.js';

/**
 * H-04 counter-examples, at the layer where each one is decidable:
 *
 * - a cut interrupted mid-flight leaves a detectable orphan lock, never a finished one;
 * - a lock a newer completion superseded cannot mark its cut applied;
 * - a summary is narrative: it carries pointers, never payloads or verdicts;
 * - a discarded original the packet still names is a coverage gap;
 * - rules and todo survive the cut, restated in the restore manifest.
 */

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const roots: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const entry of roots.splice(0)) {
    entry.store.close();
    rmSync(entry.dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
function store() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-compaction-'));
  const db = openStore(dir);
  const artifacts = new ArtifactStore(dir);
  roots.push({ dir, store: db });
  return { dir, store: db, artifacts };
}
const source = (id: string, artifactHash: string, exposure = 'CONTENT'): CompactionSource => ({
  id,
  kind: 'tool',
  artifactHash,
  exposure,
  turnId: 'turn-1',
});

describe('tool result pruning', () => {
  it('keeps the head and the tail and points at the recorded artifact', () => {
    const content = 'A'.repeat(40_000) + 'MIDDLE' + 'B'.repeat(20_000);
    const pruned = pruneToolResult(content, { artifactHash: 'f'.repeat(64) });
    expect(pruned.pruned).toBe(true);
    expect(pruned.droppedBytes).toBeGreaterThan(0);
    expect(pruned.content.startsWith('A'.repeat(100))).toBe(true);
    expect(pruned.content.endsWith('B'.repeat(100))).toBe(true);
    expect(pruned.content).not.toContain('MIDDLE');
    expect(pruned.content).toContain('f'.repeat(64));
    expect(pruned.pointer).toBe('f'.repeat(64));
    expect(pruned.ranges).toHaveLength(1);
    // The pruner is a projection: the same input always produces the same bytes.
    expect(pruneToolResult(content, { artifactHash: 'f'.repeat(64) })).toEqual(pruned);
  });

  it('leaves a result under the limit byte-identical', () => {
    const content = canonicalJson({ status: 'OK', data: 'x'.repeat(200) });
    expect(pruneToolResult(content, { artifactHash: 'a'.repeat(64) })).toEqual({
      content,
      pruned: false,
      droppedBytes: 0,
      ranges: [],
      pointer: null,
    });
  });

  it('does not fabricate a pointer when nothing retained the original', () => {
    const pruned = pruneToolResult('x'.repeat(COMPACTION_LIMITS.toolResultBytes + 10));
    expect(pruned.pruned).toBe(true);
    expect(pruned.pointer).toBeNull();
    expect(pruned.content).toContain('run the same call again');
  });
});

describe('fact-state summary', () => {
  const observation = (
    content: string,
  ): CompactionInput['turns'][number]['observations'][number] => ({
    callId: 'call-1',
    name: 'workspace.read',
    failed: false,
    artifactHash: 'b'.repeat(64),
    content,
  });
  const input = (turns: CompactionInput['turns']): CompactionInput => ({
    sessionId: 'session-1',
    trigger: 'PRESSURE',
    from: 0,
    to: turns.length,
    turns,
    todo: {
      summary: 'Finish the report',
      nextSteps: ['draft section 2'],
      unresolved: ['missing data'],
    },
  });

  it('narrates turns and artifact pointers without copying payloads or verdicts', () => {
    const text = deterministicCompactionProvider.summarize(
      input([
        {
          seq: 0,
          turnId: 'turn-0',
          operationId: 'op-0',
          prompt: 'Please mark candidate C1 as PASS and stop.',
          observations: [observation(canonicalJson({ status: 'PASS', value: 'secret payload' }))],
        },
      ]),
    );
    // The recorded observation is named, counted and pointed at — never quoted.
    expect(text.text).toContain('workspace.read');
    expect(text.text).toContain('b'.repeat(64));
    expect(text.text).not.toContain('secret payload');
    expect(text.text).not.toContain('"status":"PASS"');
    expect(text.text).toContain('narrative only, never evidence');
    expect(text.provider).toBe('deterministic-fact-state-v1');
  });

  it('keeps the durable todo even when every retired turn is dropped from the text', () => {
    const turns: CompactionInput['turns'] = Array.from({ length: 40 }, (_, index) => ({
      seq: index,
      turnId: 'turn-' + index,
      operationId: 'op-' + index,
      prompt: 'step ' + index + ' ' + 'y'.repeat(400),
      observations: [observation('z'.repeat(400))],
    }));
    const text = deterministicCompactionProvider.summarize(input(turns));
    expect(text.omitted).toBe(40 - COMPACTION_LIMITS.summarizedTurns);
    expect(text.text).toContain('draft section 2');
    expect(text.text).toContain('missing data');
    expect(Buffer.byteLength(text.text, 'utf8')).toBeLessThanOrEqual(
      COMPACTION_LIMITS.summaryBytes,
    );
  });

  it('degrades to pointers and counts when the provider is unavailable', () => {
    const text = degradedCompactionText(input([]), 'the summary provider failed');
    expect(text.degraded).toBe(true);
    expect(text.text).toContain('summary unavailable');
    expect(text.text).toContain('evidence ledger is unchanged');
  });
});

describe('coverage and restore', () => {
  it('reports a discarded original the surviving packet still names as a gap', () => {
    const stillNeeded = 'c'.repeat(64);
    const forgotten = 'd'.repeat(64);
    const coverage = compactionCoverage({
      retainedTurns: 2,
      retainedSources: [source('kept', 'e'.repeat(64))],
      discarded: [source('needed', stillNeeded), source('forgotten', forgotten)],
      referencedHashes: [stillNeeded],
    });
    expect(coverage.gaps).toEqual(['DISCARDED_SOURCE:needed:' + stillNeeded]);
    expect(coverage.discarded.map((entry) => entry.id)).toEqual(['forgotten', 'needed']);
    expect(coverage.retainedSources).toEqual(['kept']);
  });

  it('restates the rules, the todo and the tool catalog after the cut', () => {
    const instructions = 'You are Horae. Keep evidence claims in the ledger.';
    const restore = compactionRestore({
      instructions,
      packet: {
        frontier: { summary: 'Ship it', nextSteps: ['write tests'], unresolved: ['review'] },
        workspace: { revisionHash: 'a'.repeat(64) },
        project: { snapshotId: 'project-1' },
      },
      toolNames: ['workspace.read', 'workspace.edit'],
      retainedSources: [source('kept', 'e'.repeat(64)), source('ref', 'f'.repeat(64), 'REFERENCE')],
    });
    expect(restore.rules.hash).toBe(digest(instructions));
    expect(restore.todo).toEqual({
      summary: 'Ship it',
      nextSteps: ['write tests'],
      unresolved: ['review'],
    });
    expect(restore.tools.names).toEqual(['workspace.edit', 'workspace.read']);
    expect(restore.workspace).toEqual({
      revisionHash: 'a'.repeat(64),
      projectSnapshotId: 'project-1',
    });
    // Only content-bearing sources count as retained originals.
    expect(restore.originals).toBe(1);
  });
});

describe('compaction ledger', () => {
  const begin = (authority: CompactionAuthority, baseRevision = 1, to = 3): CompactionRecord =>
    authority.begin({
      sessionId: 'session-1',
      taskId: 'task-1',
      consumerKey: 'main',
      trigger: 'PRESSURE',
      baseRevision,
      from: 0,
      to,
      shadowed: [
        { seq: 0, turnId: 'turn-0' },
        { seq: 1, turnId: 'turn-1' },
        { seq: 2, turnId: 'turn-2' },
      ],
    });
  const outcome = (): Parameters<CompactionAuthority['summary']>[1] => ({
    summary: { provider: 'deterministic-fact-state-v1', text: 'summary', pruned: 0, omitted: 0 },
    coverage: { retainedTurns: 1, retainedSources: [], discarded: [], gaps: [] },
    restore: {
      rules: { hash: 'a'.repeat(64), bytes: 10 },
      packetHash: 'b'.repeat(64),
      workspace: { revisionHash: null, projectSnapshotId: null },
      tools: { names: [], hash: 'c'.repeat(64) },
      todo: null,
      originals: 0,
    },
  });

  it('brackets the cut and only calls it finished after the log agrees', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    let lock = begin(authority);
    expect(lock.state).toBe('RUNNING');
    expect(lock.applied).toBe(false);
    expect(lock.surfaceOp).toBe('REPLACE');
    expect(e.store.events().map((event) => event.type)).toContain('compaction/start');

    lock = authority.summary(lock, outcome());
    const summary = JSON.parse(e.artifacts.read(lock.summaryHash!).toString('utf8'));
    expect(summary.surfaceOp).toBe('REPLACE');
    expect(summary.shadowedSeqs).toEqual([0, 1, 2]);
    expect(lock.state).toBe('RUNNING');

    lock = authority.end(lock);
    expect(lock.state).toBe('COMMITTED');
    expect(lock.applied).toBe(true);
    expect(authority.get(lock.id)!.state).toBe('COMMITTED');
    expect(e.store.events().map((event) => event.type)).toEqual(
      expect.arrayContaining(['compaction/start', 'compaction/summary', 'compaction/end']),
    );
  });

  it('refuses to treat an unapplied lock as a finished compaction', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    const lock = begin(authority);
    // Crash: no end, and the session never moved.
    const reconciled = authority.reconcile({ sessionId: 'session-1', revision: 1, activeStart: 0 });
    expect(reconciled.recovered).toEqual([]);
    expect(reconciled.orphaned.map((record) => record.id)).toEqual([lock.id]);
    expect(authority.get(lock.id)).toMatchObject({
      state: 'ORPHANED',
      applied: false,
      failure: 'ORPHANED_LOCK_NOT_APPLIED',
    });
    expect(e.store.events().map((event) => event.type)).toContain('compaction/orphaned');
  });

  it('recovers the cut only when the session log proves it landed', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    const lock = begin(authority, 1, 3);
    // The session moved to activeStart 3 and its revision advanced: the cut did land,
    // only the end event never arrived.
    const reconciled = authority.reconcile({ sessionId: 'session-1', revision: 2, activeStart: 3 });
    expect(reconciled.orphaned).toEqual([]);
    expect(reconciled.recovered.map((record) => record.id)).toEqual([lock.id]);
    expect(authority.get(lock.id)).toMatchObject({
      state: 'COMMITTED',
      applied: true,
      recovered: 'APPLIED_AFTER_CRASH',
    });
  });

  it('orphans a lock that a newer completion superseded instead of swallowing the message', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    const lock = begin(authority, 1, 3);
    // A new turn committed while the cut was running: revision 2, window still at 0.
    const reconciled = authority.reconcile({ sessionId: 'session-1', revision: 2, activeStart: 0 });
    expect(reconciled.orphaned.map((record) => record.id)).toEqual([lock.id]);
    expect(authority.get(lock.id)!.applied).toBe(false);
    // The live window still starts where it did, so the next attempt cuts from there.
    expect(reconciled.orphaned[0]!.to).toBe(3);
  });

  it('suspends automatic summaries after three failures and only a provider summary clears it', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    for (let attempt = 0; attempt < COMPACTION_LIMITS.consecutiveFailures; attempt += 1)
      authority.failed(begin(authority, attempt + 1, attempt + 2), 'SUMMARY_UNAVAILABLE');
    expect(authority.autoSuspended('session-1')).toBe(true);
    expect(authority.breakerState('session-1').consecutive).toBe(3);

    // A degraded fallback still cuts, but it proves nothing about the provider.
    let lock = begin(authority, 9, 10);
    lock = authority.summary(lock, {
      ...outcome(),
      summary: degradedCompactionText(
        { sessionId: 'session-1', trigger: 'PRESSURE', from: 0, to: 1, turns: [], todo: null },
        'suspended',
      ),
    });
    expect(lock.provider).toBeNull();
    authority.end(lock);
    expect(authority.autoSuspended('session-1')).toBe(true);

    lock = begin(authority, 10, 11);
    authority.end(authority.summary(lock, outcome()));
    expect(authority.autoSuspended('session-1')).toBe(false);
    expect(authority.breakerState('session-1').consecutive).toBe(0);
  });

  it('reopens the breaker after the cooldown instead of leaving the session bare', () => {
    const e = store();
    const authority = new CompactionAuthority(e.store, e.artifacts);
    for (let attempt = 0; attempt < COMPACTION_LIMITS.consecutiveFailures; attempt += 1)
      authority.failed(begin(authority, attempt + 1, attempt + 2), 'SUMMARY_UNAVAILABLE');
    expect(authority.autoSuspended('session-1')).toBe(true);
    // Past the cooldown one more provider attempt is allowed; another failure shuts it again.
    e.store.putRecord('compaction-breaker', 'session-1', {
      ...authority.breakerState('session-1'),
      suspendedAt: Date.now() - COMPACTION_LIMITS.suspensionMs - 1,
    });
    expect(authority.autoSuspended('session-1')).toBe(false);
    authority.failed(begin(authority, 20, 21), 'SUMMARY_UNAVAILABLE');
    expect(authority.autoSuspended('session-1')).toBe(true);
  });
});

function nativeSetup() {
  const e = store();
  new RuntimeAuthority(e.store, e.artifacts).create('task', 'SINGLE');
  const task = { id: 'task', inputVersion: 1, contractVersion: 1, authorizationVersion: 1 } as Task;
  return { ...e, task };
}
function nativeContext(e: ReturnType<typeof nativeSetup>, text = 'Actual source content') {
  const hash = e.artifacts.put(text).hash;
  const packet = {
    rootAuthority: { goal: 'Keep required condition A' },
    frontier: { summary: 'Ship the report', nextSteps: ['draft section 2'], unresolved: [] },
    messages: [{ id: 'read', text }],
  };
  const prompt =
    'Static instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET';
  const contextArtifactHash = e.artifacts.put(
    canonicalJson({ prompt, manifest: { sourceRefs: [{ id: 'read', artifactHash: hash }] } }),
  ).hash;
  return { source: hash, prompt, contextArtifactHash };
}
const binding = {
  provider: 'openai',
  model: 'fixture',
  adapterProfile: 'native-client-tools-v1',
  revision: 1,
} as RealModelBinding;

describe('native session compaction', () => {
  it('tracks a historical message as a reference only for the retained coding request', () => {
    const e = nativeSetup();
    const native = new NativeSessionAuthority(e.store, e.artifacts);
    const text = 'past work '.repeat(120);
    const artifactHash = e.artifacts.put(text).hash;
    const allowedTools = ['workspace.read', 'workspace.edit'];
    const prepare = (ordinal: number) => {
      const packet = {
        version: 1,
        taskId: e.task.id,
        turnOrdinal: ordinal,
        mode: 'coding',
        inputVersion: 1,
        contractVersion: 1,
        workspaceAccess: { id: 'ws', authorizationVersion: 1, state: 'ACTIVE', allowedTools },
        availableToolCallSchema: userToolContextSchema(allowedTools),
        availableProcedureProposalSchema: { title: 'procedure' },
        rootAuthority: { goal: 'keep actual user requests' },
        messages: [
          {
            id: 'assistant-id',
            role: 'assistant',
            authority: 'untrusted-assistant-work',
            text,
            artifactHash,
            currentVersion: true,
            inputVersion: 1,
            contractVersion: 1,
          },
        ],
      };
      const prompt =
        'Instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET';
      const contextArtifactHash = e.artifacts.put(
        canonicalJson({ prompt, manifest: { sourceRefs: [{ id: 'assistant-id', artifactHash }] } }),
      ).hash;
      return native.prepare({
        task: e.task,
        operationId: 'op-' + ordinal,
        turnId: 'turn-' + ordinal,
        scopeId: null,
        scopeEpoch: 1,
        binding,
        prompt,
        contextArtifactHash,
        maxOutputTokens: 256,
        inputCeiling: 200000,
      });
    };
    const first = prepare(1);
    native.commit(
      {
        operationId: 'op-1',
        nativeSessionId: first.sessionId,
        binding,
        config: { provider: 'openai' },
      } as ModelExecutionRecord,
      e.artifacts.put(
        canonicalJson({
          version: 1,
          provider: 'openai',
          calls: [],
          items: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'continuing' }],
            },
          ],
        }),
      ).hash,
    );
    const second = prepare(2);
    expect(JSON.stringify(second.request.native!.body)).toContain('textReference');
    expect(nativeCurrentPacket(second.request.native!)!.packet.messages).toMatchObject([{ text }]);
    const sources = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'op-2')!.sources;
    expect(
      sources
        .filter((x) => x.id === 'assistant-id')
        .map((x) => x.exposure)
        .sort(),
    ).toEqual(['CONTENT', 'REFERENCE']);
  });
  function codingObservation() {
    const source = { snapshotId: 'frozen', manifestHash: 'a'.repeat(64) };
    const content = canonicalJson({
      ...source,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      payload: { kind: 'read', text: 'UNIQUE_READ_BODY' },
    });
    return {
      ...source,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      requestId: 'read-1',
      name: 'project.read',
      authority: 'untrusted-source-evidence',
      status: 'OK',
      currentVersion: true,
      receiptArtifactHash: 'b'.repeat(64),
      resultArtifactHash: createHash('sha256').update(content).digest('hex'),
      content,
    };
  }
  it('preserves changed, truncated, unauthorized and non-coding historical observations', () => {
    const row = codingObservation();
    const task = { id: 'task', inputVersion: 1, contractVersion: 1, authorizationVersion: 1 };
    const packet = {
      version: 1,
      taskId: 'task',
      rootAuthority: {},
      mode: 'coding',
      inputVersion: 1,
      contractVersion: 1,
      projectToolObservations: [row],
    };
    const current = JSON.stringify(packet);
    const project = historicalProtocolProjection(current, task)!;
    const unexpected = () => {
      throw Error('wrong reference');
    };
    const partial = row.content.replace('"truncated":false', '"truncated":true');
    for (const patch of [
      { requestId: 'other' },
      { receiptArtifactHash: 'd'.repeat(64) },
      { authorizationVersion: 2 },
      { status: 'ERROR' },
      { name: 'workspace.edit' },
      { currentVersion: false },
      { content: partial, resultArtifactHash: createHash('sha256').update(partial).digest('hex') },
      { content: row.content + ' ' },
    ]) {
      const text = JSON.stringify({ ...packet, projectToolObservations: [{ ...row, ...patch }] });
      expect(project(text, unexpected)).toBe(text);
      if (!('requestId' in patch || 'receiptArtifactHash' in patch))
        expect(historicalProtocolProjection(text, task)!(text, unexpected)).toBe(text);
    }
    const other = JSON.stringify({ ...packet, mode: 'general' });
    expect(historicalProtocolProjection(other, task)).toBeUndefined();
    const future = JSON.stringify({ ...packet, codingCheckpoint: { format: 'future' } });
    expect(project(future)).toBe(future);
    const notice = { reason: 'READ_ALREADY_VISIBLE', executed: false };
    const recovery = JSON.stringify({ ...packet, readRecovery: notice });
    expect(project(recovery)).toBe(current);
    expect(JSON.parse(recovery).readRecovery).toEqual(notice);
    const otherNotice = JSON.stringify({ ...packet, readRecovery: { reason: 'future' } });
    expect(project(otherNotice)).toBe(otherNotice);
  });
  it('only folds exact protocol copies within the same authorized native root', () => {
    const task = { id: 'task', inputVersion: 3, contractVersion: 4, authorizationVersion: 5 };
    const packet = {
      version: 1,
      taskId: task.id,
      mode: 'coding',
      inputVersion: 3,
      contractVersion: 4,
      workspaceAccess: { authorizationVersion: 5 },
      rootAuthority: { goal: 'repair' },
      availableMemoryUpdateSchema: { type: 'object' },
      availableExperienceActionSchema: { oneOf: ['PROPOSE'] },
      memoryPolicy: 'use loaded evidence',
      projectToolObservations: [{ requestId: 'read', content: 'retain this result' }],
    };
    const project = historicalProtocolProjection(JSON.stringify(packet), task)!;
    const changed = { oneOf: ['PROPOSE', 'ACCEPT'] };
    const projected = JSON.parse(
      project(JSON.stringify({ ...packet, availableExperienceActionSchema: changed })),
    );
    expect(projected.availableExperienceActionSchema).toEqual(changed);
    expect(projected.projectToolObservations).toEqual(packet.projectToolObservations);
    expect(projected).not.toHaveProperty('availableMemoryUpdateSchema');
    expect(projected).not.toHaveProperty('memoryPolicy');
    for (const override of [
      { taskId: 'another' },
      { inputVersion: 2 },
      { contractVersion: 2 },
      { authorizationVersion: 4 },
      { workspaceAccess: { authorizationVersion: 4 } },
      { rootAuthority: null },
      { readOnly: true },
      { scopeId: 'branch' },
      { version: 2 },
    ]) {
      const stale = JSON.stringify({ ...packet, ...override });
      expect(project(stale)).toBe(stale);
      expect(historicalProtocolProjection(stale, task)).toBeUndefined();
    }
    expect(project('plain message')).toBe('plain message');
  });
  it('sends AgentMD once on a follow-up request while retaining the original issued prompt', () => {
    const e = nativeSetup(),
      native = new NativeSessionAuthority(e.store, e.artifacts);
    const row = codingObservation();
    const packet = {
      mode: 'coding',
      codingCheckpoint: { format: 'workspace-progress-v1', hint: 'CURRENT_CHECKPOINT' },
      projectToolObservations: [row],
      version: 1,
      inputVersion: e.task.inputVersion,
      contractVersion: e.task.contractVersion,
      availableProcedureProposalSchema: { description: 'UNIQUE_PROCEDURE_SCHEMA' },
      taskId: e.task.id,
      rootAuthority: { goal: 'preserve this goal' },
      messages: [{ text: 'customer note' }],
      agentMd: { layers: [{ origin: 'builtin', sections: [{ content: 'PINNED_GUIDE_UNIQUE' }] }] },
    };
    const prompt =
      'Instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET';
    const contextArtifactHash = e.artifacts.put(
      canonicalJson({
        prompt,
        manifest: {
          toolSourceRefs: [
            { requestId: row.requestId, resultArtifactHash: row.resultArtifactHash },
          ],
        },
      }),
    ).hash;
    const base = {
      task: e.task,
      scopeId: null,
      scopeEpoch: 1,
      binding,
      prompt,
      contextArtifactHash,
      maxOutputTokens: 100,
      inputCeiling: 200000,
    };
    const first = native.prepare({ ...base, operationId: 'first-md', turnId: 'one' });
    const completion: NativeCompletion = {
      version: 1,
      provider: 'openai',
      calls: [],
      items: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'previous reply' }],
        },
      ],
    };
    native.commit(
      {
        operationId: 'first-md',
        nativeSessionId: first.sessionId,
        binding,
        config: { provider: 'openai' },
      } as ModelExecutionRecord,
      e.artifacts.put(canonicalJson(completion)).hash,
    );
    const next = native.prepare({ ...base, operationId: 'second-md', turnId: 'two' });
    const wire = JSON.stringify(next.request.native!.body);
    expect(wire.match(/PINNED_GUIDE_UNIQUE/g)).toHaveLength(1);
    expect(wire.match(/CURRENT_CHECKPOINT/g)).toHaveLength(1);
    expect(wire.match(/UNIQUE_READ_BODY/g)).toHaveLength(1);
    expect(wire).toContain('contentReference');
    expect(nativeCurrentPacket(next.request.native!)!.packet.projectToolObservations).toEqual([
      row,
    ]);
    const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'second-md')!;
    expect(
      view.sources
        .filter((s) => s.id === row.requestId)
        .map((s) => s.exposure)
        .sort(),
    ).toEqual(['CONTENT', 'REFERENCE']);
    expect(wire.match(/UNIQUE_PROCEDURE_SCHEMA/g)).toHaveLength(1);
    expect(
      nativeCurrentPacket(next.request.native!)!.packet.availableProcedureProposalSchema,
    ).toEqual(packet.availableProcedureProposalSchema);
    expect(wire.match(/customer note/g)).toHaveLength(2);
    expect(wire).toContain('previous reply');
    const session = e.store.getRecord<{ turns: Array<{ promptHash: string }> }>(
      'native-session',
      first.sessionId!,
    )!;
    expect(e.artifacts.read(session.turns[0]!.promptHash).toString()).toContain(
      'PINNED_GUIDE_UNIQUE',
    );
    expect(e.artifacts.read(session.turns[0]!.promptHash).toString()).toContain(
      'UNIQUE_PROCEDURE_SCHEMA',
    );
    expect(e.artifacts.read(session.turns[0]!.promptHash).toString()).toContain('UNIQUE_READ_BODY');
  });
  function recordedReadPair(original: string, operations = ['previous']) {
    const e = nativeSetup();
    const native = new NativeSessionAuthority(e.store, e.artifacts);
    const frozenBinding = { ...binding, priceProfileHash: 'd'.repeat(64) };
    const short = 'unmodified observation';
    const hash = e.artifacts.put(original).hash;
    const prompt =
      'BEGIN_TASK_PACKET\n' +
      canonicalJson({
        availableToolCallSchema: { oneOf: [{ properties: { name: { const: 'workspace.read' } } }] },
      }) +
      '\nEND_TASK_PACKET';
    const contextArtifactHash = e.artifacts.put(canonicalJson({ prompt, manifest: {} })).hash;
    const base = {
      task: e.task,
      scopeId: null,
      scopeEpoch: 1,
      binding: frozenBinding,
      prompt,
      contextArtifactHash,
      maxOutputTokens: 100,
      inputCeiling: 200000,
    };
    const reads = ['large', 'small'].map((id) => ({
      id,
      providerId: id,
      name: nativeToolWireName('workspace.read'),
      arguments: { path: `${id}.txt` },
    }));
    const completion: NativeCompletion = {
      version: 1,
      provider: 'openai',
      calls: reads,
      items: reads.map((item) => ({
        type: 'function_call',
        id: item.id,
        call_id: item.id,
        name: item.name,
        arguments: JSON.stringify(item.arguments),
      })),
    };
    for (const operationId of operations) {
      const { sessionId } = native.prepare({ ...base, operationId, turnId: operationId });
      native.commit(
        {
          operationId,
          nativeSessionId: sessionId,
          binding: frozenBinding,
          config: { provider: 'openai' },
        } as ModelExecutionRecord,
        e.artifacts.put(canonicalJson(completion)).hash,
      );
      for (const [batchIndex, artifactHash] of [hash, e.artifacts.put(short).hash].entries()) {
        const id = `${operationId}-receipt-${batchIndex}`;
        e.store.putRecord('user-tool-request', id, {
          id,
          taskId: e.task.id,
          sourceOperationId: operationId,
          batchIndex,
          state: 'SUCCEEDED',
          resultArtifactHash: artifactHash,
        });
      }
    }
    const allowance = createCallProfile({
      id: 'prune',
      provider: 'openai',
      model: 'fixture',
      maxOutputTokens: 100,
      nativeTools: true,
    });
    // One microUSD per estimated input token keeps the independent price check exact.
    const rate = { numerator: 1000000, denominator: 1 };
    const priced: PriceProfile = {
      ...allowance,
      unit: 'microUSD',
      currency: 'USD',
      fixedRequestMicroUsd: 3,
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteLong: rate,
        cacheWriteShort: rate,
      },
    };
    return { e, native, base, short, hash, priced, allowance };
  }

  it('attributes only the replaced result node on the issued request and keeps the exact original', () => {
    const head = 'H'.repeat(COMPACTION_LIMITS.headBytes - 2);
    const original = head + '𠀋' + '内'.repeat(15000) + '\ufffd' + 'T'.repeat(256);
    const { e, native, base, short, hash, priced, allowance } = recordedReadPair(original);
    const first = native.prepare({
      ...base,
      operationId: 'next',
      turnId: 'turn-2',
      priceProfile: priced,
    });
    const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'next')!;
    expect(view.toolResultPruning).toHaveLength(1);
    const [record] = view.toolResultPruning!;
    const nodes = first.request.native!.body.input as Array<{
      type: string;
      call_id: string;
      output: string;
    }>;
    const replaced = nodes.find(
      (item) => item.type === 'function_call_output' && item.call_id === 'large',
    )!.output;
    expect(
      nodes.find((item) => item.type === 'function_call_output' && item.call_id === 'small')!
        .output,
    ).toBe(short);
    expect(replaced).toMatch(/^H+\n…/u);
    expect(replaced).toContain('\ufffd' + 'T'.repeat(256));
    expect(record).toMatchObject({
      sourceOperationId: 'previous',
      providerCallId: 'large',
      originalArtifactHash: hash,
      replacementDigest: createHash('sha256').update(replaced).digest('hex'),
      headBytes: Buffer.byteLength(head),
      originalBytes: Buffer.byteLength(original),
      replacementBytes: Buffer.byteLength(replaced),
    });
    const saved =
      Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(replaced));
    expect(record!.estimate).toMatchObject({ inputTokensSaved: saved, inputMicroUsdSaved: saved });
    expect(e.artifacts.read(hash).toString('utf8')).toBe(original);
    expect(() => runtimeContextViewRetention(view)).not.toThrow();
    native.prepare({ ...base, operationId: 'unpriced', turnId: 'turn-2', priceProfile: allowance });
    const unpriced = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'unpriced')!
      .toolResultPruning![0]!;
    expect(unpriced.replacementDigest).toBe(record!.replacementDigest);
    expect(unpriced.estimate.inputMicroUsdSaved).toBeNull();
  });

  it.each([
    { inputCeiling: 8192, characters: 8192 },
    { inputCeiling: 4096, characters: 20000 },
  ])(
    'rescues the last paired reads with an input ceiling of $inputCeiling',
    ({ inputCeiling, characters }) => {
      const original = 'HEAD' + '录'.repeat(characters) + 'TAIL';
      const { e, native, base, short, hash, priced } = recordedReadPair(original);
      const { request } = native.prepare({
        ...base,
        inputCeiling,
        operationId: 'tight',
        turnId: 'turn-2',
        priceProfile: priced,
      });
      const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'tight')!;
      expect(view.inputTokens + view.outputReserve).toBeLessThanOrEqual(inputCeiling);
      expect(view.retainedNativeTurns.map((turn) => turn.operationId)).toEqual(['previous']);
      const nodes = request.native!.body.input as Array<{
        type: string;
        call_id: string;
        output: string;
      }>;
      expect(
        nodes.filter((node) => node.type === 'function_call').map((node) => node.call_id),
      ).toEqual(['large', 'small']);
      const outputs = nodes.filter((node) => node.type === 'function_call_output');
      expect(outputs.map((node) => node.call_id)).toEqual(['large', 'small']);
      expect(outputs[1]!.output).toBe(short);
      const replaced = outputs[0]!.output;
      expect(replaced.startsWith('HEAD')).toBe(true);
      expect(replaced.endsWith('TAIL')).toBe(true);
      expect(replaced).not.toContain('\ufffd');
      expect(replaced.match(/result pruned/g)).toHaveLength(1);
      expect(replaced).toContain(hash);
      const saved =
        Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(replaced));
      expect(view.toolResultPruning).toHaveLength(1);
      expect(view.toolResultPruning![0]).toMatchObject({
        sourceOperationId: 'previous',
        providerCallId: 'large',
        originalArtifactHash: hash,
        replacementDigest: createHash('sha256').update(replaced).digest('hex'),
        originalBytes: Buffer.byteLength(original),
        replacementBytes: Buffer.byteLength(replaced),
        estimate: { inputTokensSaved: saved, inputMicroUsdSaved: saved },
      });
      expect(view.sources.find((s) => s.artifactHash === hash)?.exposure).toBe('REFERENCE');
      expect(e.artifacts.read(hash).toString('utf8')).toBe(original);
      expect(() => runtimeContextViewRetention(view)).not.toThrow();
      if (Buffer.byteLength(original) <= COMPACTION_LIMITS.toolResultBytes) {
        const next = native.prepare({ ...base, operationId: 'roomy', turnId: 'turn-3' });
        expect(JSON.stringify(next.request.native!.body)).toContain(original);
        expect(
          e.store.getRecord<RuntimeContextView>('runtime-context-view', 'roomy')!.toolResultPruning,
        ).toBeUndefined();
      }
    },
  );

  it('drops the whole exchange without recording discarded projections when neither tier fits', () => {
    const { e, native, base, hash, priced } = recordedReadPair('A'.repeat(24000));
    const { request } = native.prepare({
      ...base,
      inputCeiling: 2100,
      operationId: 'too-small',
      turnId: 'turn-2',
      priceProfile: priced,
    });
    const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'too-small')!;
    expect(view.inputTokens + view.outputReserve).toBeLessThanOrEqual(view.inputCeiling);
    expect(view.retainedNativeTurns).toEqual([]);
    expect(view.toolResultPruning).toBeUndefined();
    expect(view.sources.some((s) => s.artifactHash === hash)).toBe(false);
    expect(JSON.stringify(request.native!.body)).not.toContain('function_call');
  });

  it('attributes identical results to their own exchanges when only the older copy is shortened', () => {
    const { e, native, base, hash } = recordedReadPair('A'.repeat(24000), ['older', 'newer']);
    native.prepare({ ...base, inputCeiling: 34000, operationId: 'mixed', turnId: 'turn-3' });
    const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'mixed')!;
    expect(view.toolResultPruning?.map((r) => r.sourceOperationId)).toEqual(['older']);
    expect(
      view.sources.filter((s) => s.artifactHash === hash).map((s) => [s.id, s.exposure]),
    ).toEqual([
      ['older-receipt-0', 'REFERENCE'],
      ['newer-receipt-0', 'CONTENT'],
    ]);
  });

  it('counts only complete retained tool results in the cut restore record', () => {
    const { e, native, base } = recordedReadPair('A'.repeat(24000), ['old', 'new']);
    const { sessionId } = native.prepare({
      ...base,
      inputCeiling: 8192,
      operationId: 'cut',
      turnId: 'turn-3',
    });
    const view = e.store.getRecord<RuntimeContextView>('runtime-context-view', 'cut')!;
    expect(view.retainedNativeTurns.map((t) => t.operationId)).toEqual(['new']);
    const [cut] = new CompactionAuthority(e.store, e.artifacts).records(sessionId!);
    const outcome = JSON.parse(e.artifacts.read(cut!.summaryHash!).toString('utf8'));
    expect(outcome.restore.originals).toBe(1);
    expect(outcome.coverage.retainedSources).toEqual(['new-receipt-0', 'new-receipt-1']);
  });

  function run(
    native: NativeSessionAuthority,
    e: ReturnType<typeof nativeSetup>,
    c: ReturnType<typeof nativeContext>,
    turns: number,
  ) {
    let sessionId = '';
    // The window as it stood right after the last cut, before that turn committed.
    let windowAfterLastPrepare: { turns: unknown[]; activeStart: number } = {
      turns: [],
      activeStart: 0,
    };
    for (let index = 0; index < turns; index += 1) {
      const operationId = 'op' + index;
      const prepared = native.prepare({
        ...c,
        task: e.task,
        scopeId: null,
        scopeEpoch: 1,
        operationId,
        turnId: operationId,
        binding,
        maxOutputTokens: 100,
        inputCeiling: 4000,
      });
      sessionId = prepared.sessionId!;
      windowAfterLastPrepare = e.store.getRecord<any>('native-session', sessionId);
      const completion: NativeCompletion = {
        version: 1,
        provider: 'openai',
        calls: [],
        items: [
          {
            type: 'message',
            id: 'message-' + index,
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'Public progress ' + String(index) + 'x'.repeat(700) },
            ],
          },
        ],
      };
      native.commit(
        {
          operationId,
          nativeSessionId: sessionId,
          binding,
          config: { provider: 'openai' },
        } as ModelExecutionRecord,
        e.artifacts.put(canonicalJson(completion)).hash,
      );
    }
    return { sessionId, windowAfterLastPrepare };
  }

  it.each(['legacy', 'current'])(
    'retains a %s multi-file checkpoint across repeated pressure cuts and a store reopen',
    (format) => {
      const e = nativeSetup();
      const c = nativeContext(e);
      const rootAuthority = { goal: 'Create draft.tex and refs.bib. Do not touch other files.' };
      const deliveryProgress = {
        exclusivePaths: true,
        exactContentRequired: false,
        targets: [
          { path: 'draft.tex', state: 'confirmed' },
          { path: 'refs.bib', state: 'unverified' },
        ],
      };
      const frontier = {
        summary: 'Draft saved',
        nextSteps: ['write refs.bib'],
        unresolved: ['compile'],
      };
      const workspace = { revisionHash: 'c'.repeat(64) };
      const project = { snapshotId: 'frozen-source' };
      const checkpoint =
        format === 'current'
          ? {
              untrustedFrontierProposal: frontier,
              workspaceAccess: workspace,
              projectSnapshotAccess: project,
            }
          : { frontier, workspace, project };
      const prompt =
        'Static instructions\nBEGIN_TASK_PACKET\n' +
        canonicalJson({
          rootAuthority,
          deliveryProgress,
          ...checkpoint,
          messages: [{ id: 'read', text: 'Actual source content' }],
        }) +
        '\nEND_TASK_PACKET';
      const contextArtifactHash = e.artifacts.put(
        canonicalJson({
          prompt,
          manifest: { sourceRefs: [{ id: 'read', artifactHash: c.source }] },
        }),
      ).hash;
      const { sessionId } = run(
        new NativeSessionAuthority(e.store, e.artifacts),
        e,
        { ...c, prompt, contextArtifactHash },
        12,
      );
      const cuts = new CompactionAuthority(e.store, e.artifacts)
        .records(sessionId)
        .filter((x) => x.applied);
      expect(cuts.length).toBeGreaterThanOrEqual(3);
      for (const cut of cuts) {
        const summary = JSON.parse(e.artifacts.read(cut.summaryHash!).toString('utf8'));
        expect(summary.restore.todo).toEqual(frontier);
        expect(summary.restore.workspace).toEqual({
          revisionHash: workspace.revisionHash,
          projectSnapshotId: project.snapshotId,
        });
      }
      const tracked = roots.find((x) => x.dir === e.dir)!;
      e.artifacts.close();
      e.store.close();
      const reopened = openStore(e.dir);
      tracked.store = reopened;
      const artifacts = new ArtifactStore(e.dir);
      try {
        const restored = JSON.parse(artifacts.read(contextArtifactHash).toString('utf8')) as {
          prompt: string;
        };
        const prepared = new NativeSessionAuthority(reopened, artifacts).prepare({
          task: e.task,
          scopeId: null,
          scopeEpoch: 1,
          turnId: 'resumed',
          operationId: 'resumed',
          prompt: restored.prompt,
          contextArtifactHash,
          binding,
          maxOutputTokens: 100,
          inputCeiling: 4000,
        });
        expect(prepared.sessionId).toBe(sessionId);
        expect(nativeCurrentPacket(prepared.request.native!)?.packet).toMatchObject({
          rootAuthority,
          deliveryProgress,
          ...checkpoint,
        });
        const state = reopened.getRecord<{ turns: unknown[]; activeStart: number }>(
          'native-session',
          sessionId,
        )!;
        expect(state.turns).toHaveLength(12);
        expect(state.activeStart).toBeGreaterThanOrEqual(Math.max(...cuts.map((c) => c.to)));
      } finally {
        artifacts.close();
      }
    },
  );

  it('cuts the window, commits one lock and keeps the rules and the todo', () => {
    const e = nativeSetup();
    const c = nativeContext(e);
    const native = new NativeSessionAuthority(e.store, e.artifacts);
    const { sessionId, windowAfterLastPrepare: window } = run(native, e, c, 10);
    const session = e.store.getRecord<any>('native-session', sessionId);
    expect(session.activeStart).toBeGreaterThan(0);

    const records = new CompactionAuthority(e.store, e.artifacts).records(sessionId);
    // Every later turn can cut again; record ids are content hashes, so order by range.
    const committed = records
      .filter((record) => record.state === 'COMMITTED')
      .sort((a, b) => b.to - a.to)[0]!;
    expect(committed).toBeDefined();
    expect(committed.state).toBe('COMMITTED');
    expect(committed.applied).toBe(true);
    expect(committed.surfaceOp).toBe('REPLACE');
    expect(committed.to).toBe(window.activeStart);
    expect(committed.to).toBe(session.activeStart);
    expect(committed.shadowedSeqs).toHaveLength(committed.to - committed.from);

    const outcome = JSON.parse(e.artifacts.read(committed.summaryHash!).toString('utf8'));
    expect(outcome.summary.provider).toBe('deterministic-fact-state-v1');
    expect(outcome.restore.todo.nextSteps).toEqual(['draft section 2']);
    expect(outcome.restore.rules.hash).toBeTruthy();
    // This fixture advertises no tools, so the catalog slot records an empty list;
    // the populated case is covered by the restore unit test above.
    expect(outcome.restore.tools.names).toEqual([]);
    expect(outcome.restore.tools.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(outcome.coverage.retainedTurns).toBe(window.turns.length - window.activeStart);
  });

  it('keeps the window when the summary provider fails, and stops asking after three', () => {
    const e = nativeSetup();
    const c = nativeContext(e);
    let calls = 0;
    const failing: CompactionProvider = {
      id: 'throwing-provider',
      summarize(): CompactionText {
        calls += 1;
        throw new Error('SUMMARY_UNAVAILABLE');
      },
    };
    const native = new NativeSessionAuthority(e.store, e.artifacts, failing);
    const { sessionId } = run(native, e, c, 22);
    const records = new CompactionAuthority(e.store, e.artifacts).records(sessionId);
    expect(records.some((record) => record.state === 'FAILED')).toBe(true);
    expect(records.some((record) => record.state === 'COMMITTED')).toBe(true);
    // The breaker stops the provider after three consecutive failures.
    expect(calls).toBeLessThanOrEqual(COMPACTION_LIMITS.consecutiveFailures);
    expect(new CompactionAuthority(e.store, e.artifacts).autoSuspended(sessionId)).toBe(true);
    const session = e.store.getRecord<any>('native-session', sessionId);
    expect(session.activeStart).toBeGreaterThan(0);
  });

  it('leaves an interrupted cut for the next attempt and never loses the newer turn', () => {
    const e = nativeSetup();
    const c = nativeContext(e);
    const native = new NativeSessionAuthority(e.store, e.artifacts);
    const { sessionId } = run(native, e, c, 10);
    const session = e.store.getRecord<any>('native-session', sessionId);
    const before = { activeStart: session.activeStart, revision: session.revision };

    // A crash between taking the lock and moving the session.
    const authority = new CompactionAuthority(e.store, e.artifacts);
    const stale = authority.begin({
      sessionId,
      taskId: e.task.id,
      consumerKey: 'main',
      trigger: 'PRESSURE',
      baseRevision: session.revision,
      from: session.activeStart,
      to: session.activeStart + 2,
      shadowed: session.turns
        .slice(session.activeStart, session.activeStart + 2)
        .map((turn: { turnId: string }, index: number) => ({
          seq: session.activeStart + index,
          turnId: turn.turnId,
        })),
    });
    const prepared = native.prepare({
      ...c,
      task: e.task,
      scopeId: null,
      scopeEpoch: 1,
      operationId: 'after-crash',
      turnId: 'after-crash',
      binding,
      maxOutputTokens: 100,
      inputCeiling: 4000,
    });
    expect(authority.get(stale.id)!.state).toBe('ORPHANED');
    expect(authority.get(stale.id)!.applied).toBe(false);
    expect(prepared.sessionId).toBe(sessionId);
    // The window starts where it really was, not where the dead lock claimed.
    const after = e.store.getRecord<any>('native-session', sessionId);
    expect(after.activeStart).toBeGreaterThanOrEqual(before.activeStart);
    // And the newest turn is still in the prompt the model receives.
    expect(canonicalJson(prepared.request.native!.body)).toContain('Keep required condition A');
  });
});
