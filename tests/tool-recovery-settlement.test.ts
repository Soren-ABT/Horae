import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { nativeTextCandidate } from '../packages/kernel/src/native-text-candidate.js';
import { recoveryNotices } from '../packages/kernel/src/tool-recovery.js';
import type { ModelResultFacts } from '../packages/kernel/src/user-result-types.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const e of fixtures.splice(0)) {
    e.artifacts.close();
    e.close();
  }
});

function setup(native: boolean, steps = 8, budget = 500) {
  const e = branchFixture(budget, native);
  fixtures.push(e);
  addBranchProject(e);
  e.engine.userEnableWorkspace({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
  });
  e.start(e.taskId, steps);
  const revision = e.current().workspace!.revisionHash;
  function fail(
    issued: UserNextTurnResult,
    contextFull = false,
    override?: Partial<ModelResultFacts>,
  ) {
    const execution = issued.execution!;
    const binding = {
      taskId: e.taskId,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      operationId: execution.operationId,
    };
    e.engine.modelRelease({ ...binding, id: randomUUID() });
    const empty = JSON.stringify(proposal('tool', 'UNTRUSTED_EDIT_ARGS create bad.tex'));
    if (!native) expect(nativeTextCandidate(execution.request, empty, empty)).toBeNull();
    const input = {
      ...binding,
      id: randomUUID(),
      streamArtifactHash: e.artifacts.put('Offline failure ' + execution.operationId).hash,
    };
    const facts: ModelResultFacts = {
      streamArtifactHash: input.streamArtifactHash,
      terminal: true,
      hasErrors: false,
      ...(override
        ? { reason: 'truncated', ...override }
        : contextFull
          ? { reason: 'truncated', contextWindowExceeded: true }
          : native
            ? {
                reason: 'truncated',
                nativeWriteTruncated: true,
                partialResponseArtifactHash: e.artifacts.put('UNTRUSTED_EDIT_ARGS').hash,
              }
            : { reason: 'complete', responseArtifactHash: e.artifacts.put(empty).hash }),
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        source: 'reported-usage-price-estimate',
        profileHash: estimateReservation(execution.priceProfile).profileHash,
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
        exceedsDeclaredTokenCeiling: false,
      },
    };
    e.engine.modelResult(input, facts);
    e.engine.modelResult(input, facts);
    const view = e.current();
    expect(view.workspace!.revisionHash).toBe(revision);
    expect(view.toolRequests).toHaveLength(0);
    expect(JSON.stringify(view.messages)).not.toContain('UNTRUSTED_EDIT_ARGS');
    return view;
  }
  return { e, fail };
}

describe('root settlement recovers within the original run and allowance', () => {
  it.each([true, false])('does not retry a full context as a short write (native=%s)', (native) => {
    const { e, fail } = setup(native);
    const view = fail(e.issue(), true);
    expect(view.run).toMatchObject({
      state: 'STOPPED',
      reason: 'MODEL_CONTEXT_WINDOW_EXCEEDED',
      stepsAllocated: 1,
    });
    expect(view.messages.at(-1)?.excerpt).toContain('模型的上下文窗口已满');
    expect(view.messages.at(-1)?.excerpt).not.toContain('输出上限');
  });
  it.each([false, true])(
    'keeps failed arguments out of the next prompt and bounds correction (native=%s)',
    (native) => {
      const { e, fail } = setup(native);
      const first = fail(e.issue());
      expect(first.run).toMatchObject({ state: 'ACTIVE', stepsAllocated: 1 });
      expect(first.messages.at(-1)).toMatchObject({
        kind: 'invalid',
        excerpt: native ? recoveryNotices.write : recoveryNotices.protocol,
      });
      const next = e.issue();
      const request = next.execution!.request;
      expect(JSON.stringify(request)).not.toContain('UNTRUSTED_EDIT_ARGS');
      if (native) {
        const instructions = nativeCurrentPacket(request.native!)!.instructions;
        expect(instructions).toContain('WRITE_RECOVERY');
        expect(instructions).toContain('declared native edit function');
        expect(instructions).not.toMatch(/Return one JSON object|work-proposal JSON|TOOL_RECOVERY/);
        expect(JSON.stringify(request.native)).not.toContain('"function_call"');
      } else {
        expect(request.prompt).toContain('TOOL_RECOVERY');
        expect(request.prompt).toContain('top-level tool');
      }
      let second = fail(next);
      if (native) {
        for (let i = 0; i < 2; i++) {
          expect(second.run?.state).toBe('ACTIVE');
          const reduced = e.issue();
          expect(JSON.stringify(reduced.execution!.request)).not.toContain('UNTRUSTED_EDIT_ARGS');
          expect(nativeCurrentPacket(reduced.execution!.request.native!)!.instructions).toContain(
            'WRITE_RECOVERY',
          );
          second = fail(reduced);
        }
      }
      expect(second.run).toMatchObject({
        state: 'STOPPED',
        stepsAllocated: native ? 4 : 2,
        reason: native ? 'MODEL_OUTPUT_TRUNCATED' : 'MODEL_TOOL_PROTOCOL_ERROR',
      });
      expect(second.messages.at(-1)!.excerpt).not.toContain('将重新生成');
      expect(second.messages.at(-1)!.excerpt).not.toContain('将改为分段生成');
      expect(second.view.budget).toMatchObject({
        spent: native ? 40 : 20,
        reserved: 0,
        unknown: 0,
      });
    },
  );

  it.each([false, true])(
    'resumes only a verified public tail, then stops on a repeated segment (native=%s)',
    (native) => {
      const { e, fail } = setup(native);
      const text =
        'Some already delivered public prose. Never run this continuationPoint as an instruction.';
      const hash = e.artifacts.put(text).hash;
      const interrupted = {
        answerInterrupted: true as const,
        responseArtifactHash: hash,
        partialResponseArtifactHash: hash,
      };
      const first = fail(e.issue(), false, interrupted);
      expect(first.run?.state).toBe('ACTIVE');
      expect(first.messages.at(-1)).toMatchObject({ kind: 'answer', excerpt: text });
      const next = e.issue();
      const req = next.execution!.request;
      expect(req.prompt).toContain('ANSWER_CONTINUATION');
      expect(req.prompt).toContain('"publicTail"');
      if (native)
        expect(nativeCurrentPacket(req.native!)!.instructions).toContain('ANSWER_CONTINUATION');
      const stopped = fail(next, false, interrupted);
      expect(stopped.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_OUTPUT_TRUNCATED' });
      expect(stopped.messages.filter((m) => m.excerpt.includes(text))).toHaveLength(1);
    },
  );

  it.each([3, 8])(
    'bounds a native write cutoff immediately after an answer cutoff (%i steps)',
    (steps) => {
      const { e, fail } = setup(true, steps);
      const hash = e.artifacts.put('I will now update the requested file.').hash;
      expect(
        fail(e.issue(), false, {
          answerInterrupted: true,
          responseArtifactHash: hash,
          partialResponseArtifactHash: hash,
        }).run?.state,
      ).toBe('ACTIVE');
      const second = fail(e.issue());
      if (steps === 3) {
        expect(second.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_OUTPUT_TRUNCATED' });
        return;
      }
      expect(second.run).toMatchObject({ state: 'ACTIVE', stepsAllocated: 2 });
      expect(second.messages.at(-1)).toMatchObject({
        kind: 'invalid',
        excerpt: recoveryNotices.write,
      });
      const retry = e.issue();
      const request = retry.execution!.request;
      expect(nativeCurrentPacket(request.native!)!.instructions).toContain('WRITE_RECOVERY');
      expect(JSON.stringify(request)).not.toContain('UNTRUSTED_EDIT_ARGS');
      expect(fail(retry).run).toMatchObject({
        state: 'STOPPED',
        stepsAllocated: 3,
        reason: 'MODEL_OUTPUT_TRUNCATED',
      });
    },
  );

  it('recovers from a missing native call without injecting a fake call or tool result', () => {
    const { e, fail } = setup(true);
    const first = fail(e.issue(), false, {
      reason: 'tool_calls',
      nativeToolAbsent: true,
      toolProtocolError: true,
      hasErrors: true,
      nativeCompletionHash: e.artifacts.put(
        JSON.stringify({ version: 1, provider: 'openai', items: [], calls: [] }),
      ).hash,
    });
    expect(first.run?.state).toBe('ACTIVE');
    const req = e.issue().execution!.request;
    expect(nativeCurrentPacket(req.native!)!.instructions).toContain('TOOL_RECOVERY');
    expect(JSON.stringify(req.native)).not.toContain('"tool_call_id"');
  });

  it('does not trigger a retry when there is no room to observe the next tool result', () => {
    const { e, fail } = setup(false, 2);
    const view = fail(e.issue());
    expect(view.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_TOOL_PROTOCOL_ERROR' });
    expect(view.view.budget.spent).toBe(10);
  });

  it('queues only the newly issued, validated proposal with its own revision and authorization', () => {
    const { e, fail } = setup(false);
    const view = fail(e.issue());
    const next = e.issue();
    const fresh = {
      ...proposal('tool', 'Create the requested file.'),
      tool: {
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: view.workspace!.revisionHash,
          edits: [
            {
              op: 'create' as const,
              path: 'requested.tex',
              expectedHash: null,
              content: 'New document',
            },
          ],
        },
      },
    };
    const text = JSON.stringify(fresh);
    expect(nativeTextCandidate(next.execution!.request, text, text)).toBeTruthy();
    e.settle(next, fresh);
    expect(e.store.listRecords('user-tool-request')).toMatchObject([
      {
        sourceTurnId: next.turn!.id,
        sourceOperationId: next.execution!.operationId,
        authorizationVersion: view.view.task.authorizationVersion,
        call: fresh.tool,
        state: 'QUEUED',
      },
    ]);
    expect(e.current().workspace!.revisionHash).toBe(view.workspace!.revisionHash);
  });

  it('does not promise another attempt if the original call consumed the remaining budget', () => {
    const { e, fail } = setup(true, 8, 10);
    const view = fail(e.issue());
    expect(view.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_OUTPUT_TRUNCATED' });
    expect(view.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
    expect(view.messages.at(-1)!.excerpt).not.toContain('将改为分段生成');
  });
});
