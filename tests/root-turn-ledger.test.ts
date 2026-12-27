import { expect, it, vi } from 'vitest';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';
import { RootTurnContexts } from '../packages/kernel/src/root-turn-context.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';

function instrument() {
  const env = branchFixture(500, true, 'coding', 'Create a file named probe.txt in the workspace.');
  addBranchProject(env, { 'probe-input.txt': 'hello' });
  env.engine.userEnableWorkspace({
    taskId: env.taskId,
    expectedRevision: env.engine.view(env.taskId).task.revision,
  });
  env.start();
  const target = env.engine as unknown as { rootTurnContexts(): RootTurnContexts };
  const contexts = target.rootTurnContexts();
  const host = contexts['host'];
  const select = vi.spyOn(target, 'rootTurnContexts').mockReturnValue(contexts);
  const tools = vi.spyOn(host, 'tools');
  const messages = vi.spyOn(host, 'messages');
  const binding = vi.spyOn(host, 'runtimeBinding');
  const stages = vi.spyOn(host, 'stages');
  const get = vi.spyOn(env.store, 'getRecord');
  const close = () => {
    for (const spy of [get, tools, messages, binding, stages, select]) spy.mockRestore();
    env.artifacts.close();
    env.close();
  };
  return { env, contexts, host, tools, messages, binding, stages, get, close };
}
it('collects each ledger only once per root preparation, then sees new rows on the next turn', () => {
  const { env, tools, messages, binding, stages, close } = instrument();
  try {
    const first = env.issue();
    expect(first.execution).toBeDefined();
    const counts = () => [tools, messages, binding, stages].map((spy) => spy.mock.calls.length);
    expect(counts()).toEqual([1, 1, 1, 1]);
    env.settle(first, proposal('progress', 'Fresh observation after the previous turn.'));
    for (const spy of [tools, messages, binding, stages]) spy.mockClear();
    const next = env.issue();
    expect(next.execution).toBeDefined();
    expect(counts()).toEqual([1, 1, 1, 1]);
    expect(
      messages.mock.results[0]!.value.some((m: { role: string }) => m.role === 'assistant'),
    ).toBe(true);
    expect(next.execution!.request.prompt).toContain('Fresh observation');
  } finally {
    close();
  }
});

it('loads each recall directory once and rechecks visibility for every new request', () => {
  const { env, contexts, host, tools, messages, stages, close } = instrument();
  const access = vi.spyOn(host, 'disclosable');
  try {
    const task = env.engine.view(env.taskId).task;
    const refs = (['message', 'tool', 'stage'] as const).flatMap((kind) =>
      [0, 1].map((i) => {
        const id = kind + i;
        const expectedArtifactHash = env.artifacts.put('中' + id).hash;
        return { id, kind, expectedArtifactHash, offsetBytes: 0, maxBytes: 4 };
      }),
    );
    const rows = refs.map((r) => ({
      id: r.id,
      taskId: task.id,
      artifactHash: r.expectedArtifactHash,
      resultArtifactHash: r.expectedArtifactHash,
      recallEligibility: 'AUTHORIZED',
    }));
    messages.mockReturnValue(rows.slice(0, 2) as unknown as ReturnType<typeof host.messages>);
    tools.mockReturnValue(rows.slice(2, 4) as unknown as ReturnType<typeof host.tools>);
    stages.mockReturnValue(rows.slice(4) as unknown as ReturnType<typeof host.stages>);
    access.mockReturnValue(true);
    const pages = contexts.sourceRecallPages(task, refs);
    expect(pages.map((p) => p.content)).toEqual(['中m', '中m', '中t', '中t', '中s', '中s']);
    expect([tools, messages, stages].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 1]);
    expect(access).toHaveBeenCalledTimes(2);
    access.mockReturnValue(false);
    expect(() => contexts.sourceRecallPages(task, [refs[2]!])).toThrow(
      'outside the current public sources',
    );
    expect(tools).toHaveBeenCalledTimes(2);
    stages.mockReturnValue([]);
    expect(() => contexts.sourceRecallPages(task, [refs[4]!])).toThrow(
      'outside the current public sources',
    );
    messages.mockReturnValue([
      { ...rows[0], reasoningWorkUnitId: 'other' },
    ] as unknown as ReturnType<typeof host.messages>);
    expect(() => contexts.sourceRecallPages(task, [refs[0]!])).toThrow(
      'outside the current public sources',
    );
    expect(contexts.sourceRecallPages(task, [refs[0]!], 'other')[0]!.content).toBe('中m');
    expect(() =>
      contexts.sourceRecallPages(
        task,
        [{ ...refs[0]!, expectedArtifactHash: refs[1]!.expectedArtifactHash }],
        'other',
      ),
    ).toThrow('outside the current public sources');
  } finally {
    access.mockRestore();
    close();
  }
});
it('authenticates a large recalled original once, retaining a page and one boundary byte', () => {
  const { env, contexts, messages, host, close } = instrument();
  try {
    const task = env.engine.view(env.taskId).task;
    const expectedArtifactHash = env.artifacts.put('z'.repeat(1024 * 1024) + '台😀END').hash;
    const ref = {
      id: 'large',
      kind: 'message' as const,
      expectedArtifactHash,
      offsetBytes: 1024 * 1024,
      maxBytes: 6,
    };
    messages.mockReturnValue([{ id: 'large', artifactHash: expectedArtifactHash }] as ReturnType<
      typeof host.messages
    >);
    const full = vi.spyOn(env.artifacts, 'read');
    const range = vi.spyOn(env.artifacts, 'readRange');
    try {
      expect(contexts.sourceRecallPages(task, [ref])[0]).toMatchObject({
        content: '台',
        nextOffsetBytes: ref.offsetBytes + 3,
      });
      expect(full).not.toHaveBeenCalled();
      expect(range).toHaveBeenCalledExactlyOnceWith(expectedArtifactHash, ref.offsetBytes, 7);
    } finally {
      range.mockRestore();
      full.mockRestore();
    }
  } finally {
    close();
  }
});
it('does not resolve jobs or serialize arguments for undisclosed execution requests', () => {
  const { env, tools, get, close } = instrument();
  try {
    const task = env.engine.view(env.taskId).task;
    const hidden = Array.from(
      { length: 80 },
      (_, i) =>
        ({
          id: 'excluded' + i,
          taskId: task.id,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          authorizationVersion: task.authorizationVersion,
          state: 'QUEUED',
          resultArtifactHash: null,
          executionJobId: 'hidden-job-' + i,
          sourceTurnId: 'historical',
          sourceOperationId: 'historical',
          call: {
            name: 'workspace.run',
            arguments: { argv: ['hidden-argument-' + i], timeoutMs: 100 },
          },
        }) as UserToolRequest,
    );
    tools.mockReturnValue(hidden);
    const result = env.issue();
    expect(result.execution).toBeDefined();
    expect(JSON.stringify(result.execution!.request)).not.toContain('hidden-argument-');
    const jobs = get.mock.calls.filter(
      ([kind, id]) => kind === 'execution-job' && id.startsWith('hidden-job-'),
    );
    expect(jobs).toHaveLength(0);
  } finally {
    close();
  }
});
