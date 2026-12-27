import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import {
  canonicalJson,
  type Task,
  type ModelExecutionRecord,
} from '../packages/contracts/src/index.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import {
  RuntimeContextAuthority,
  TaskMemoryAuthority,
} from '../packages/kernel/src/context-runtime.js';
import { NativeSessionAuthority } from '../packages/kernel/src/native-session.js';
import { userToolContextSchema } from '../packages/kernel/src/context-tool-schema.js';
import type { RealModelBinding } from '../packages/contracts/src/model-execution.js';
import type { NativeCompletion } from '../packages/providers/src/native-conversation.js';
const roots: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of roots.splice(0)) {
    e.store.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-runtime-context-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  roots.push({ dir, store });
  new RuntimeAuthority(store, artifacts).create('task', 'SINGLE');
  const task = { id: 'task', inputVersion: 1, contractVersion: 1, authorizationVersion: 1 } as Task;
  return { dir, store, artifacts, task };
}
function context(e: ReturnType<typeof setup>, text = 'Actual source content') {
  const source = e.artifacts.put(text).hash,
    reference = e.artifacts.put('Unloaded source').hash;
  const packet = {
      rootAuthority: { goal: 'Keep required condition A' },
      messages: [{ id: 'read', text }],
      objects: { refs: [{ id: 'ref', version: reference }] },
    },
    prompt =
      'Static instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET';
  const contextArtifactHash = e.artifacts.put(
    canonicalJson({
      prompt,
      manifest: {
        sourceRefs: [{ id: 'read', artifactHash: source }],
        omittedMessageIds: ['omitted'],
      },
    }),
  ).hash;
  return { source, reference, prompt, contextArtifactHash };
}
describe('source-bound context and memory', () => {
  it('selects older relevant memory before truncation and separates unmatched conditions', () => {
    const e = setup(),
      c = context(e),
      memory = new TaskMemoryAuthority(e.store, e.artifacts);
    const views = new RuntimeContextAuthority(e.store, e.artifacts);
    for (let i = 0; i < 20; i++) {
      const operationId = 'memory-' + i;
      views.issue({
        ...c,
        task: e.task,
        scopeId: null,
        operationId,
        turnId: operationId,
        inputCeiling: 10000,
        request: { prompt: c.prompt, maxOutputTokens: 100 },
      });
      memory.apply(e.task, null, operationId, [
        {
          key: 'note-' + i,
          expectedVersion: null,
          content:
            i === 0 ? 'Torque calibration coefficient is 17 Nm' : 'Unrelated observation ' + i,
          sources: [{ id: 'read', artifactHash: c.source }],
          disposition: 'REMEMBER',
          ...(i === 0
            ? { conditions: [{ name: 'unitSystem', value: 'SI' }], recheckWhen: ['Recalibration'] }
            : {}),
        },
      ]);
    }
    expect(memory.view(e.task, null).entries.some((e) => e.key === 'note-0')).toBe(false);
    const selected = memory.view(e.task, null, {
      query: 'torque calibration',
      conditions: [{ name: 'unitSystem', value: 'SI' }],
    });
    const entry = selected.entries.find((e) => e.key === 'note-0')!;
    expect(entry).toBeDefined();
    expect(memory.readable(e.task, null, entry.id, entry.version)).toBe(true);
    expect(memory.readable(e.task, 'another-scope', entry.id, entry.version)).toBe(false);
    const mismatch = memory.view(e.task, null, {
      query: 'torque calibration',
      conditions: [{ name: 'unitSystem', value: 'Imperial' }],
    });
    expect(mismatch.entries.some((e) => e.key === 'note-0')).toBe(false);
    expect(mismatch.conditionOmissions).toContainEqual({
      id: entry.id,
      version: entry.version,
      reason: 'CONDITION_MISMATCH',
    });
    expect(
      memory
        .view(e.task, null, { query: 'torque calibration' })
        .entries.find((e) => e.key === 'note-0')!.conditionAssessment!.status,
    ).toBe('CONDITION_UNKNOWN');
  });
  it('tracks retained packet and tool disclosures without reviving retired sources', () => {
    const e = setup(),
      native = new NativeSessionAuthority(e.store, e.artifacts);
    const binding = {
      provider: 'openai',
      model: 'fixture',
      adapterProfile: 'native-client-tools-v1',
      revision: 1,
    } as RealModelBinding;
    const old = context(e, 'Unique measured source alpha');
    const packet = { rootAuthority: { goal: 'Keep required condition A' }, messages: [] };
    const prompt =
      'Static instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET';
    const current = {
      prompt,
      contextArtifactHash: e.artifacts.put(canonicalJson({ prompt, manifest: {} })).hash,
    };
    const prepare = (id: string, c: typeof current, capacity = 10000) =>
      native.prepare({
        ...c,
        task: e.task,
        scopeId: null,
        scopeEpoch: 1,
        operationId: id,
        turnId: id,
        binding,
        maxOutputTokens: 100,
        inputCeiling: capacity,
      });
    const commit = (id: string, sessionId: string, size = 10) =>
      native.commit(
        {
          operationId: id,
          nativeSessionId: sessionId,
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
                content: [{ type: 'output_text', text: 'x'.repeat(size) }],
              },
            ],
          }),
        ).hash,
      );
    const first = prepare('retained-1', old);
    commit('retained-1', first.sessionId!, 1500);
    const second = prepare('retained-2', current);
    expect(canonicalJson(second.request.native!.body)).toContain('Unique measured source alpha');
    expect(
      new TaskMemoryAuthority(e.store, e.artifacts).apply(e.task, null, 'retained-2', [
        {
          key: 'retained-source',
          expectedVersion: null,
          content: 'Observed alpha.',
          sources: [{ id: 'read', artifactHash: old.source }],
          disposition: 'REMEMBER',
        },
      ]),
    ).toMatchObject([{ status: 'COMMITTED' }]);
    expect(e.store.getRecord<any>('runtime-context-view', 'retained-2').ownSources).toEqual([]);
    commit('retained-2', second.sessionId!);
    const third = prepare('retained-3', current, 1800);
    expect(canonicalJson(third.request.native!.body)).not.toContain('Unique measured source alpha');
    expect(e.store.getRecord<any>('runtime-context-view', 'retained-3').sources).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'read' })]),
    );
  });
  it('binds a workspace note to the actual read even when another tool exposed the same file', () => {
    const e = setup();
    const views = new RuntimeContextAuthority(e.store, e.artifacts);
    const memory = new TaskMemoryAuthority(e.store, e.artifacts);
    const payload = { kind: 'read', path: 'index.ts', text: 'export const n = 1;\n' };
    const bytes = canonicalJson(payload);
    function source(id: string) {
      const receipt = canonicalJson({ id, payload });
      return {
        id,
        kind: 'tool',
        exposure: 'CONTENT' as const,
        artifactHash: e.artifacts.put(receipt).hash,
        contentHash: e.artifacts.put(bytes).hash,
        offsetBytes: Buffer.byteLength(receipt.slice(0, receipt.indexOf(bytes))),
        lengthBytes: Buffer.byteLength(bytes),
      };
    }
    const project = source('project');
    const workspace = source('workspace');
    expect(project.contentHash).toBe(workspace.contentHash);
    expect(project.artifactHash).not.toBe(workspace.artifactHash);
    const { id, artifactHash, offsetBytes, lengthBytes } = workspace;
    const c = context(e);
    for (const operationId of ['reference', 'derived', 'literal']) {
      const literal = operationId === 'literal';
      const loaded =
        operationId === 'derived'
          ? { ...project, derivedFrom: [{ id, artifactHash, offsetBytes, lengthBytes }] }
          : project;
      views.issue({
        ...c,
        task: e.task,
        scopeId: null,
        operationId,
        turnId: operationId,
        inputCeiling: 10000,
        request: {
          prompt: [bytes, literal ? bytes : 'workspace read reference', c.prompt].join('\n'),
          maxOutputTokens: 100,
        },
        retainedSources: [loaded, { ...workspace, exposure: literal ? 'CONTENT' : 'REFERENCE' }],
      });
      expect(
        memory.apply(e.task, null, operationId, [
          {
            key: 'current-file',
            expectedVersion: null,
            content: 'Workspace file exports n.',
            sources: [{ id, artifactHash }],
            disposition: 'REMEMBER',
          },
        ]),
      ).toMatchObject([{ status: literal ? 'COMMITTED' : 'SOURCE_NOT_LOADED' }]);
    }
  });
  it('distinguishes loaded contents from references and commits memory with version checks', () => {
    const e = setup(),
      c = context(e),
      views = new RuntimeContextAuthority(e.store, e.artifacts),
      memory = new TaskMemoryAuthority(e.store, e.artifacts);
    const issue = (operationId: string) =>
      views.issue({
        ...c,
        task: e.task,
        scopeId: null,
        operationId,
        turnId: operationId,
        inputCeiling: 10000,
        request: { prompt: c.prompt, maxOutputTokens: 100 },
      })!;
    const view = issue('op1');
    expect(view.sources.find((s) => s.id === 'read')?.exposure).toBe('CONTENT');
    expect(view.sources.find((s) => s.id === 'ref')?.exposure).toBe('REFERENCE');
    expect(view.omittedIds).toEqual(['omitted']);
    expect(view.inputBytes).toBeGreaterThan(100);
    const update = {
      key: 'finding',
      expectedVersion: null,
      content: 'Remember the measured result',
      sources: [{ id: 'read', artifactHash: c.source }],
      disposition: 'REMEMBER' as const,
    };
    expect(memory.apply(e.task, null, 'op1', [update])).toMatchObject([{ status: 'COMMITTED' }]);
    expect(memory.apply(e.task, null, 'op1', [update])).toMatchObject([{ status: 'COMMITTED' }]);
    const old = memory.view(e.task, null).entries[0]!;
    issue('op2');
    expect(
      memory.apply(e.task, null, 'op2', [{ ...update, content: 'Overwrite without version' }]),
    ).toMatchObject([{ status: 'CONFLICT' }]);
    expect(memory.view(e.task, null).entries[0]!.version).toBe(old.version);
    issue('op3');
    expect(
      memory.apply(e.task, null, 'op3', [
        { ...update, key: 'unread', sources: [{ id: 'ref', artifactHash: c.reference }] },
      ]),
    ).toMatchObject([{ status: 'SOURCE_NOT_LOADED' }]);
    expect(memory.view({ ...e.task, inputVersion: 2 }, null).entries[0]!.applicability).toBe(
      'RECHECK_AFTER_USER_INPUT',
    );
    expect(memory.view({ ...e.task, authorizationVersion: 2 }, null).entries).toEqual([]);
    expect(memory.view(e.task, 'worker')).toMatchObject({ entries: [] });
    issue('op4');
    memory.apply(e.task, null, 'op4', [
      { ...update, expectedVersion: old.version, disposition: 'INVALIDATE' },
    ]);
    expect(memory.view(e.task, null).entries[0]!.state).toBe('INVALIDATED');
    expect(e.store.getRecord('task-memory-version', old.version)).toMatchObject({
      state: 'ACTIVE',
    });
    const changed = { ...e.task, authorizationVersion: 2 };
    views.issue({
      ...c,
      task: changed,
      scopeId: null,
      operationId: 'fresh',
      turnId: 'fresh',
      inputCeiling: 10000,
      request: { prompt: c.prompt, maxOutputTokens: 100 },
    });
    expect(memory.apply(changed, null, 'fresh', [update])).toMatchObject([{ status: 'COMMITTED' }]);
    expect(memory.view(changed, null).entries[0]!.previousVersion).not.toBeNull();
    expect(memory.view(changed, null).receipts).toHaveLength(1);
  });
  it('never compresses away an unpaired native call and resumes using the recorded denial', () => {
    const e = setup(),
      c = context(e),
      native = new NativeSessionAuthority(e.store, e.artifacts),
      binding = {
        provider: 'openai',
        model: 'fixture',
        adapterProfile: 'native-client-tools-v1',
        revision: 1,
      } as RealModelBinding;
    const prepared = native.prepare({
      ...c,
      task: e.task,
      scopeId: null,
      scopeEpoch: 1,
      operationId: 'call',
      turnId: 'call',
      binding,
      maxOutputTokens: 100,
      inputCeiling: 10000,
    });
    const call = {
      id: 'call-1',
      providerId: 'call-1',
      name: 'horae_tool',
      arguments: { call: { name: 'objects.list', arguments: { limit: 2 } } },
    };
    const completion: NativeCompletion = {
      version: 1,
      provider: 'openai',
      calls: [call],
      items: [
        {
          type: 'function_call',
          id: 'fc-1',
          call_id: 'call-1',
          name: 'horae_tool',
          arguments: JSON.stringify(call.arguments),
        },
      ],
    };
    native.commit(
      {
        operationId: 'call',
        nativeSessionId: prepared.sessionId,
        binding,
        config: { provider: 'openai' },
      } as ModelExecutionRecord,
      e.artifacts.put(canonicalJson(completion)).hash,
    );
    e.store.putRecord('user-tool-request', 'request', {
      id: 'request',
      taskId: e.task.id,
      sourceOperationId: 'call',
      state: 'QUEUED',
      batchIndex: 0,
    });
    const before = e.store.getRecord('native-session', prepared.sessionId!);
    e.store.putRecord('user-state', e.task.id, { runId: 'run' });
    e.store.putRecord('context-consumer', `${e.task.id}:run:root:1`, {
      rebase: 0,
      clearRevision: 1,
      clearArtifactHashes: [c.source],
    });
    expect(() =>
      native.prepare({
        ...c,
        task: e.task,
        scopeId: null,
        scopeEpoch: 1,
        operationId: 'blocked',
        turnId: 'blocked',
        binding,
        maxOutputTokens: 100,
        inputCeiling: 10,
      }),
    ).toThrow('not settled');
    expect(e.store.getRecord('native-session', prepared.sessionId!)).toEqual(before);
    e.store.putRecord('context-consumer', `${e.task.id}:run:root:1`, {
      rebase: 0,
      clearRevision: 0,
    });
    e.store.putRecord('user-tool-request', 'request', {
      id: 'request',
      taskId: e.task.id,
      sourceOperationId: 'call',
      state: 'FAILED',
      batchIndex: 0,
      resultArtifactHash: e.artifacts.put('{"status":"INVALID_REQUEST","reason":"APPROVAL_DENIED"}')
        .hash,
    });
    const resumed = native.prepare({
      ...c,
      task: e.task,
      scopeId: null,
      scopeEpoch: 1,
      operationId: 'resumed',
      turnId: 'resumed',
      binding,
      maxOutputTokens: 100,
      inputCeiling: 10000,
    });
    expect(canonicalJson(resumed.request.native!.body)).toContain('APPROVAL_DENIED');
    expect(e.store.getRecord<any>('runtime-context-view', 'resumed').sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'request', kind: 'tool', exposure: 'CONTENT' }),
      ]),
    );
    expect(resumed.sessionId).toBe(prepared.sessionId);
  });
  it.each([
    ['workspace_edit', 'append'],
    ['horae_tool', 'append'],
    ['workspace_edit', 'patch'],
    ['horae_tool', 'patch'],
  ] as const)(
    'pairs a rejected %s from before %s without masking a live or missing receipt',
    (name, op) => {
      const e = setup();
      const native = new NativeSessionAuthority(e.store, e.artifacts);
      const binding = {
        provider: 'openai',
        model: 'fixture',
        adapterProfile: 'native-client-tools-v1',
        revision: 1,
      } as RealModelBinding;
      const current = userToolContextSchema(['workspace.edit']);
      const legacy = JSON.parse(JSON.stringify(current));
      const items = legacy.oneOf[0].properties.arguments.properties.edits.items;
      items.oneOf = items.oneOf.filter(
        (item: { properties: { op: { const: string } } }) =>
          item.properties.op.const !== 'patch' && item.properties.op.const !== op,
      );
      const prompt = (schema: unknown) =>
        'BEGIN_TASK_PACKET\n' +
        canonicalJson({ messages: [], availableToolCallSchema: schema }) +
        '\nEND_TASK_PACKET';
      const prepare = (id: string, schema: unknown = current) =>
        native.prepare({
          task: e.task,
          scopeId: null,
          scopeEpoch: 1,
          operationId: id,
          turnId: id,
          prompt: prompt(schema),
          binding,
          maxOutputTokens: 100,
          inputCeiling: 20000,
        });
      const prepared = prepare('old', legacy);
      const execution = {
        operationId: 'old',
        taskId: e.task.id,
        turnId: 'old',
        nativeSessionId: prepared.sessionId,
        request: prepared.request,
        binding,
        config: { provider: 'openai' },
      } as ModelExecutionRecord;
      const edit = { op, expectedHash: 'a'.repeat(64), path: 'draft.tex' };
      const args = {
        expectedRevisionHash: 'b'.repeat(64),
        edits: [
          op === 'append'
            ? { ...edit, content: 'end' }
            : { ...edit, hunks: [{ oldText: 'old', newText: 'new' }] },
        ],
      };
      const input =
        name === 'horae_tool' ? { call: { name: 'workspace.edit', arguments: args } } : args;
      const completion: NativeCompletion = {
        version: 1,
        provider: 'openai',
        calls: [{ id: 'c1', providerId: 'c1', name, arguments: input }],
        items: [
          {
            type: 'function_call',
            id: 'fc1',
            call_id: 'c1',
            name,
            arguments: JSON.stringify(input),
          },
        ],
      };
      native.commit(execution, e.artifacts.put(canonicalJson(completion)).hash);
      expect(() => prepare('unknown')).toThrow(/result is missing/);
      e.store.putRecord('model-execution', 'old', {
        ...execution,
        request: { ...prepared.request, prompt: prompt(current) },
      });
      expect(() => prepare('advertised')).toThrow(/result is missing/);
      e.store.putRecord('model-execution', 'old', execution);
      const replay = prepare('replay');
      expect(replay.sessionId).toBe(prepared.sessionId);
      const body = replay.request.native!.body as {
        input: { type: string; call_id: string; output: string }[];
      };
      const results = body.input.filter((item) => item.type === 'function_call_output');
      expect(results).toHaveLength(1);
      expect(results[0]!.call_id).toBe('c1');
      expect(JSON.parse(results[0]!.output)).toMatchObject({
        status: 'INVALID_ARGUMENTS',
        reason: expect.stringContaining('did not support ' + op),
      });
      expect(e.store.listRecords('user-tool-request')).toEqual([]);
      const request = { id: 'request', sourceOperationId: 'old', taskId: e.task.id, batchIndex: 0 };
      for (const state of ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED']) {
        e.store.putRecord('user-tool-request', 'request', { ...request, state });
        expect(() => prepare('pending')).toThrow(/not settled/);
      }
      e.store.putRecord('user-tool-request', 'request', {
        ...request,
        state: 'FAILED',
        resultArtifactHash: e.artifacts.put(
          '{"status":"INVALID_REQUEST","reason":"APPROVAL_DENIED"}',
        ).hash,
      });
      const denied = canonicalJson(prepare('denied').request.native!.body);
      expect(denied).toContain('APPROVAL_DENIED');
      expect(denied).not.toContain('did not support ' + op);
    },
  );
  it('compacts whole native exchanges, keeps root obligations, and preserves the prior view on failure', () => {
    const e = setup(),
      c = context(e),
      native = new NativeSessionAuthority(e.store, e.artifacts);
    const binding = {
      provider: 'openai',
      model: 'fixture',
      adapterProfile: 'native-client-tools-v1',
      revision: 1,
    } as RealModelBinding;
    let sessionId = '';
    for (let n = 0; n < 10; n++) {
      const operationId = 'op' + n,
        prepared = native.prepare({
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
      const completion: NativeCompletion = {
        version: 1,
        provider: 'openai',
        calls: [],
        items: [
          {
            type: 'message',
            id: 'message-' + n,
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'Public progress ' + String(n) + 'x'.repeat(700) },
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
      expect(canonicalJson(prepared.request.native!.body)).toContain('Keep required condition A');
    }
    const before = e.store.getRecord<any>('native-session', sessionId);
    expect(before.activeStart).toBeGreaterThan(0);
    expect(before.turns).toHaveLength(10);
    expect(e.store.listRecords('context-compaction').length).toBeGreaterThan(0);
    expect(() =>
      e.store.transaction(() =>
        native.prepare({
          ...c,
          prompt: 'x'.repeat(20000),
          task: e.task,
          scopeId: null,
          scopeEpoch: 1,
          operationId: 'bad',
          turnId: 'bad',
          binding,
          maxOutputTokens: 100,
          inputCeiling: 4000,
        }),
      ),
    ).toThrow('capacity');
    expect(e.store.getRecord('native-session', sessionId)).toEqual(before);
    const changed = native.prepare({
      ...c,
      task: { ...e.task, authorizationVersion: 2 },
      scopeId: null,
      scopeEpoch: 1,
      operationId: 'new',
      turnId: 'new',
      binding,
      maxOutputTokens: 100,
      inputCeiling: 4000,
    });
    expect(changed.sessionId).not.toBe(sessionId);
    expect(e.store.getRecord<any>('native-session', sessionId).turns).toHaveLength(10);
  });
});
