import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blankDraft,
  draftKey,
  readDraft,
  saveDraft,
  type LocalDraft,
} from '../apps/desktop/src/renderer/research-draft.js';
import { ReasoningRequestScope } from '../apps/desktop/src/renderer/reasoning-request-scope.js';
import { createReasoningCommands } from '../apps/desktop/src/renderer/reasoning-command-controller.js';
import { readPendingReasoning } from '../apps/desktop/src/renderer/reasoning-draft.js';
import { readReasoningCandidate } from '../apps/desktop/src/renderer/reasoning-artifact-read.js';
import type {
  StartUserReasoningInput,
  UserReasoningView,
} from '../packages/contracts/src/reasoning-assist.js';

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
const input: StartUserReasoningInput = {
  taskId: 'task-a',
  workUnitId: 'unit-a',
  expectedRevision: 2,
  expectedRunId: null,
  expectedOwnerEpoch: 1,
  question: 'Under A and B, is C valid?',
  target: { kind: 'ROOT' },
  maxCalls: 4,
  runPolicy: { maxSteps: 8 },
};
function commandFixture(start: (value: StartUserReasoningInput) => Promise<UserReasoningView>) {
  const local = storage(),
    jobs: Promise<unknown>[] = [];
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('window', { horae: { startUserReasoning: vi.fn(start) } });
  const ports: Parameters<typeof createReasoningCommands>[0] = {
    taskId: input.taskId,
    pendingRef: { current: null },
    setSelectionState: vi.fn(),
    setSelectionError: vi.fn(),
    setError: vi.fn(),
    setPending: vi.fn(),
    perform: async (_label, work) => {
      const pending = work().catch(() => {});
      jobs.push(pending);
      await pending;
    },
    generation: { current: 0 },
    setDetail: vi.fn(),
    setCurrent: vi.fn(),
    selectedRef: { current: null },
    setSelectedId: vi.fn(),
    acknowledge: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    rejectedRef: { current: null },
    setRejectedCode: vi.fn(),
    rejectedCode: null,
    selection: { enabled: true, maxCalls: 4, runMaxSteps: 8, target: { kind: 'ROOT' } },
    detail: null,
    scope: new ReasoningRequestScope(input.taskId),
  };
  return { local, jobs, ports, commands: createReasoningCommands(ports) };
}
afterEach(() => vi.unstubAllGlobals());

describe('research draft recovery and scoped reasoning controllers', () => {
  it('restores incomplete original-version drafts and preserves unreadable or cross-task bytes', () => {
    const local = storage();
    const draft: LocalDraft = {
      version: 1,
      taskId: 'task-a',
      dossierId: 'dossier',
      baseKey: 'old-fence',
      dirty: true,
      draft: {
        ...blankDraft(),
        claims: [
          {
            id: 'claim',
            revision: 1,
            type: 'HYPOTHESIS',
            text: '',
            scope: '',
            assumptions: [],
            dependsOn: [],
            required: false,
          },
        ],
      },
      advanced: '{ unfinished',
      advancedEdited: true,
    };
    expect(saveDraft('task-a', draft, local)).toBe('');
    expect(readDraft('task-a', local).value).toEqual(draft);
    local.values.set(draftKey('task-b'), local.values.get(draftKey('task-a'))!);
    const saved = local.values.get(draftKey('task-b'));
    expect(readDraft('task-b', local).error).toContain('无法恢复');
    expect(local.values.get(draftKey('task-b'))).toBe(saved);
    expect(
      readDraft('task-c', {
        getItem: () => {
          throw new Error('Storage denied');
        },
      }).error,
    ).toContain('无法恢复');
    expect(
      saveDraft('task-a', draft, {
        setItem: () => {
          throw new Error('Storage full');
        },
      }),
    ).toContain('尚未保存');
    expect(local.values.get(draftKey('task-a'))).toBe(local.values.get(draftKey('task-b')));
  });
  it('rejects old read generations and unmounted/task-switched lifetimes while preserving write ACK eligibility across refresh', () => {
    const scope = new ReasoningRequestScope('task-a');
    const write = scope.capture(),
      first = scope.beginRead(),
      latest = scope.beginRead();
    expect(scope.current(first)).toBe(false);
    expect(scope.current(latest)).toBe(true);
    expect(scope.current(write)).toBe(true);
    scope.setIdentity('task-b');
    expect(scope.current(write)).toBe(false);
    const mounted = scope.capture();
    scope.dispose();
    scope.activate();
    expect(scope.current(mounted)).toBe(false);
  });
  it('retries the exact persisted reasoning identity after a lost ACK instead of sending an edited question', async () => {
    let calls = 0;
    const result = { unit: { workUnitId: input.workUnitId } } as UserReasoningView;
    const f = commandFixture(async () => {
      if (++calls === 1) throw new Error('ACK_LOST');
      return result;
    });
    f.commands.submit(input);
    await f.jobs[0];
    expect(readPendingReasoning('task-a', () => f.local).value).toEqual(input);
    f.commands.submit({ ...input, question: 'New unsent question', workUnitId: 'other-unit' });
    await f.jobs[1];
    expect(window.horae.startUserReasoning).toHaveBeenNthCalledWith(1, input);
    expect(window.horae.startUserReasoning).toHaveBeenNthCalledWith(2, input);
    expect(f.ports.acknowledge).toHaveBeenCalledWith(result, input);
  });
  it('keeps persisted recovery identity when a late successful response belongs to a departed task', async () => {
    let resolve!: (value: UserReasoningView) => void;
    const f = commandFixture(
      () =>
        new Promise((accept) => {
          resolve = accept;
        }),
    );
    f.commands.submit(input);
    f.ports.scope.setIdentity('task-b');
    resolve({ unit: { workUnitId: input.workUnitId } } as UserReasoningView);
    await f.jobs[0];
    expect(f.ports.setDetail).not.toHaveBeenCalled();
    expect(f.ports.acknowledge).not.toHaveBeenCalled();
    expect(f.ports.refresh).not.toHaveBeenCalled();
    expect(readPendingReasoning('task-a', () => f.local).value).toEqual(input);
  });
  it('does not dispatch reasoning when persisting its original identity fails', () => {
    const f = commandFixture(async () => ({}) as UserReasoningView);
    vi.stubGlobal('localStorage', {
      ...f.local,
      setItem: () => {
        throw new Error('full');
      },
    });
    f.commands.submit(input);
    expect(window.horae.startUserReasoning).not.toHaveBeenCalled();
    expect(f.ports.setError).toHaveBeenCalledWith(expect.stringContaining('未发送请求'));
  });
  it('requires complete artifact bytes before a reasoning report can enable judgment', async () => {
    const candidate = {
      turnId: 'turn',
      artifactHash: 'a'.repeat(64),
      reportArtifactHash: 'b'.repeat(64),
    };
    const proposal = JSON.stringify({
      version: 1,
      kind: 'candidate',
      message: '完整公开推理',
      frontier: { summary: 'delivered', nextSteps: [], unresolved: [] },
    });
    const report = JSON.stringify({
      result: 'PARTIAL',
      claims: [],
      assumptions: [],
      unresolved: ['not proved'],
    });
    const read = async (hash: string) => {
      const content = hash === candidate.artifactHash ? proposal : report;
      return { content, size: Buffer.byteLength(content) };
    };
    expect(await readReasoningCandidate(candidate, 4, read)).toMatchObject({
      epoch: 4,
      candidateHash: candidate.artifactHash,
      message: '完整公开推理',
      report: { result: 'PARTIAL' },
    });
    await expect(
      readReasoningCandidate(candidate, 4, async (hash) => ({ ...(await read(hash)), size: 1 })),
    ).rejects.toThrow('未完整读取');
  });
});
