import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';
import { Engine } from '../packages/kernel/src/engine.js';
import * as contextCompiler from '../packages/kernel/src/user-context.js';
import { AGENT_MD_GUIDANCE } from '../packages/kernel/src/root-instructions.js';
import { Engine as BaselineEngine } from '../research/lifecycle-architecture-audit-20261110/context-requests-baseline/engine-oracle.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { projectReadReceipt } from '../packages/kernel/src/project-read-protocol.js';
import {
  prepareReleasedTool,
  type ReleasedToolClient,
} from '../packages/kernel/src/released-tool.js';
import type {
  UserNextTurnResult,
  UserTaskState,
  UserRunRecord,
} from '../packages/contracts/src/user-task.js';

const identity = vi.hoisted(() => ({ next: 0 }));
vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  randomUUID: () => `00000000-0000-4000-8000-${String(++identity.next).padStart(12, '0')}`,
}));
const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.useRealTimers();
  fixtures.splice(0).forEach((e) => e.close());
});
type TurnEngine = Pick<Engine, 'userAppend' | 'userStart' | 'userNextTurn'>;
type EngineConstructor = new (...args: ConstructorParameters<typeof Engine>) => TurnEngine;
type Scenario = 'required-result' | 'native-first' | 'missing-result' | 'invalid-recall';
async function observe(Constructor: EngineConstructor, scenario: Scenario) {
  identity.next = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-11T10:00:00.000Z'));
  const e = branchFixture(500, scenario === 'native-first');
  fixtures.push(e);
  addBranchProject(e);
  const engine = new Constructor(e.store, e.artifacts, e.owner);
  engine.userAppend({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    message: 'Retain this exact original instruction and its immutable reference.',
  });
  engine.userStart({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    maxSteps: 4,
  });
  const first = engine.userNextTurn({
    id: 'oracle-first',
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    runId: e.current().run!.id,
  });
  const capture = (next: UserNextTurnResult | null, error: unknown = null) => ({
    error,
    context: next?.execution?.contextArtifactHash
      ? JSON.parse(e.artifacts.read(next.execution.contextArtifactHash).toString('utf8'))
      : null,
    request: next?.execution
      ? JSON.parse(e.artifacts.read(next.execution.requestArtifactHash).toString('utf8'))
      : null,
    execution: next?.execution ?? null,
    turn: next?.turn ?? null,
    run: e.store.getRecord<UserRunRecord>(
      'user-run',
      e.store.getRecord<UserTaskState>('user-state', e.taskId)!.runId!,
    ),
    budget: e.engine.view(e.taskId).budget,
    consumed: e.store
      .recordsForTask<any>('user-tool-request', e.taskId)
      .map((r) => ({ id: r.id, consumedByTurn: r.consumedByTurn })),
  });
  if (scenario === 'native-first') return capture(first);
  e.settle(first, {
    ...proposal('tool'),
    tool: { name: 'project.read', arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 } },
  });
  const issued = e.release(),
    descriptor = issued.descriptor!;
  if (!('summary' in descriptor)) throw new Error('PROJECT_DESCRIPTOR_REQUIRED');
  const client: ReleasedToolClient = {
    view: async (id) => e.engine.view(id),
    putArtifact: async (text) => e.artifacts.put(text),
    request: async () => {
      throw new Error('UNEXPECTED_EXECUTOR_RPC');
    },
  };
  const work = await prepareReleasedTool(client, e.directory, issued);
  const result = e.artifacts.put(canonicalJson(work.result));
  const receipt = e.artifacts.put(canonicalJson(projectReadReceipt(descriptor, result.hash)));
  e.engine.userToolResult({
    id: 'oracle-tool-result',
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    requestId: issued.request!.id,
    receiptArtifactHash: receipt.hash,
  });
  const runId = e.current().run!.id;
  if (scenario === 'missing-result') {
    const { unlinkSync } = await import('node:fs');
    unlinkSync(e.artifacts.pathFor(result.hash));
  }
  if (scenario === 'invalid-recall') {
    const state = e.store.getRecord<UserTaskState>('user-state', e.taskId)!;
    state.recallSources = [
      {
        id: 'missing-source',
        kind: 'message',
        expectedArtifactHash: 'a'.repeat(64),
        offsetBytes: 0,
        maxBytes: 64,
      },
    ];
    e.store.putRecord('user-state', e.taskId, state);
  }
  try {
    return capture(
      engine.userNextTurn({
        id: 'oracle-next',
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        runId,
      }),
    );
  } catch (error) {
    return capture(
      null,
      error instanceof Error
        ? {
            name: error.name,
            message: 'code' in error && error.code === 'ENOENT' ? 'ENOENT' : error.message,
            code: 'code' in error ? error.code : null,
          }
        : String(error),
    );
  }
}
describe('request construction matches the frozen pre-migration Engine', () => {
  it.each<Scenario>(['required-result', 'native-first', 'missing-result', 'invalid-recall'])(
    '%s preserves prompt/manifest/request bytes, hashes, budget and failure boundaries',
    async (scenario) => {
      const before = await observe(BaselineEngine, scenario);
      // The captured engine predates AgentMD and delivery guidance. Exercise the
      // legacy compiler inputs, then verify the modern instructions and tools separately.
      const build = contextCompiler.buildUserContext;
      const legacy = vi
        .spyOn(contextCompiler, 'buildUserContext')
        .mockImplementation(({ deliveryGuide: _guide, ...source }) => build(source));
      try {
        expect(await observe(Engine, scenario)).toEqual(before);
      } finally {
        legacy.mockRestore();
      }
      const after = await observe(Engine, scenario);
      if (after.context && before.context) {
        const packet = (prompt: string) =>
          JSON.parse(prompt.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!);
        const { agentMd, ...data } = packet(after.context.prompt);
        expect(data).toEqual(packet(before.context.prompt));
        expect(agentMd.layers).toHaveLength(1);
        expect(
          after.context.manifest.instructions.agentMd.loaded.map((part: { id: string }) => part.id),
        ).toEqual(['core', 'mode-general']);
        expect(after.context.prompt).toContain(AGENT_MD_GUIDANCE);
        expect(after.context.manifest.promptHash).toBe(
          createHash('sha256').update(after.context.prompt).digest('hex'),
        );
        expect(after.context.manifest.byteLength).toBe(Buffer.byteLength(after.context.prompt));
        expect(after.execution!.contextArtifactHash).toBe(
          createHash('sha256').update(canonicalJson(after.context)).digest('hex'),
        );
        expect(after.execution!.requestArtifactHash).toBe(
          createHash('sha256').update(canonicalJson(after.request)).digest('hex'),
        );
        if (scenario === 'native-first') {
          const currentNative = after.request.request.native.body;
          const baselineNative = before.request.request.native.body;
          const { agentMd: nativeAgentMd, ...nativeInput } = JSON.parse(
            currentNative.input[0].content,
          );
          expect(nativeAgentMd).toEqual(agentMd);
          expect(nativeInput).toEqual(JSON.parse(baselineNative.input[0].content));
          expect(currentNative.instructions).toContain(AGENT_MD_GUIDANCE);
          const controls = currentNative.tools.filter(
            (tool: { name: string }) => tool.name === 'horae_request_workspace',
          );
          expect(controls).toHaveLength(1);
          expect(controls[0].parameters.required).toEqual(['question']);
          expect(currentNative.instructions).toContain('horae_request_workspace');
          expect(
            currentNative.tools.filter(
              (tool: { name: string }) => tool.name !== 'horae_request_workspace',
            ),
          ).toEqual(baselineNative.tools ?? []);
        }
      } else {
        expect(after).toEqual(before);
      }
      if (scenario === 'required-result') {
        expect(JSON.stringify(after.context)).toContain('source-token: read-only project content');
        expect(after.consumed[0]!.consumedByTurn).toBe(after.turn!.id);
      }
      if (scenario === 'invalid-recall')
        expect(after.run?.reason).toBe('CONTEXT_REFERENCE_INVALID');
    },
  );
});
