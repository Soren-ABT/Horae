// Run from the workspace root after pnpm build. Each observation uses a private fixture.
import { randomBytes } from 'node:crypto';
import { createServer } from 'vite';
import { AssistantPreview } from '../dist/packages/control/src/assistant-preview.js';
import { openSessionServer } from '../dist/packages/control/src/session-server.js';
import { ActivityAuthority } from '../dist/packages/kernel/src/activity-state.js';
import {
  readSessionRunEvents,
  readSessionRunResult,
} from '../dist/packages/kernel/src/session-read.js';
import { isTextToolEnvelope } from '../dist/packages/kernel/src/text-tool-proposal.js';
import { HistoricalToolOutcome } from '../dist/packages/kernel/src/historical-tool-outcome.js';
import { readEventStream } from '../dist/packages/sdk/src/event-stream.js';
import { ArtifactStore } from '../dist/packages/storage/src/artifacts.js';
import { withTemporaryStore } from '../dist/packages/storage/src/store.js';

async function observePreparationOnWire() {
  const preview = new AssistantPreview('op', false, true);
  preview.observe(
    { type: 'tool', id: 'call', name: 'workspace.list', arguments: '', complete: false },
    1,
  );
  const requestedCursors = [];
  let pageReads = 0;
  const control = {
    async request(method, params) {
      if (method === 'desktop.readAssistantPreview') {
        requestedCursors.push([params.operationId ?? null, params.afterSequence]);
        return preview.read(params);
      }
      if (method !== 'desktop.sessionRunEvents') throw new Error('Unexpected call ' + method);
      pageReads++;
      const run = {
        id: 'run',
        outcome: pageReads <= 3 ? 'RUNNING' : 'DELIVERED',
        reason: null,
        stepsAllocated: 1,
        maxSteps: 1,
      };
      return { events: [], cursor: 0, hasMore: false, run };
    },
  };
  const token = randomBytes(32).toString('base64url');
  const server = await openSessionServer(control, { token, port: 0 });
  try {
    const response = await fetch(server.url + '/v1/sessions/task/runs/run/events', {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('Unexpected HTTP status ' + response.status);
    const clone = response.clone();
    const [body, decoded] = await Promise.all([
      response.text(),
      Array.fromAsync(readEventStream(clone, 'run')),
    ]);
    const preparations = body
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((frame) => frame.type === 'output.preview');
    return {
      requestedCursors,
      wire: preparations.map(({ reset, preparingTools }) => ({ reset, preparingTools })),
      sdkPreparationCounts: decoded
        .filter((frame) => frame.type === 'output.preview')
        .map((frame) => frame.preparingTools ?? null),
    };
  } finally {
    await server.close();
  }
}

function observeLegacyHistory() {
  return withTemporaryStore((store) => {
    const taskId = 'task',
      runId = 'run',
      turnId = 'turn',
      operationId = 'op',
      messageId = 'answer';
    const artifacts = new ArtifactStore(store.dataDir);
    const response = JSON.stringify({
      version: 1,
      kind: 'tool',
      message: 'Read the directory',
      frontier: { summary: 'inspect', nextSteps: [], unresolved: [] },
      toolCall: { name: 'workspace.list', arguments: { cursor: 0, limit: 10 } },
    });
    const hash = artifacts.put(response).hash;
    const run = {
      id: runId,
      taskId,
      state: 'STOPPED',
      reason: 'DELIVERED',
      stepsAllocated: 1,
      maxSteps: 3,
    };
    const turn = {
      id: turnId,
      taskId,
      runId,
      operationId,
      proposalKind: null,
      responseArtifactHash: hash,
      ordinal: 1,
    };
    const execution = { taskId, turnId, operationId, request: { prompt: 'fixture' } };
    store.transaction(() => {
      store.putRecord('task', taskId, { id: taskId });
      store.putRecord('user-root', taskId, { taskId });
      store.putRecord('user-state', taskId, { runId });
      store.putRecord('user-run', runId, run);
      store.putRecord('user-turn', turnId, turn);
      store.putRecord('model-execution', operationId, execution);
      store.putRecord('user-message', messageId, {
        id: messageId,
        taskId,
        turnId,
        operationId,
        role: 'assistant',
        kind: 'answer',
        artifactHash: hash,
        sequence: 2,
      });
      store.appendEvent({ taskId, type: 'UserRunAuthorized', payload: { runId } });
      store.appendEvent({ taskId, type: 'UnrelatedFixtureEvent', payload: {} });
      store.appendEvent({
        taskId,
        type: 'UserProposalRecorded',
        payload: { turnId, operationId, messageId },
      });
    });
    const ref = { taskId, runId };
    const history = new HistoricalToolOutcome(store, artifacts, taskId);
    const result = readSessionRunResult(store, artifacts, ref);
    const events = readSessionRunEvents(store, artifacts, { ...ref, after: 0 });
    return {
      historicalToolDetected: history.unexecuted(turnId, operationId),
      runOutcome: result.run.outcome,
      apiReturnsWireText: result.lastMessage?.text === response,
      publicSequences: events.events.map((event) => event.sequence),
      pageCursor: events.cursor,
    };
  });
}

function observeActivityOutcomes() {
  const cases = [
    ['SUCCEEDED', 'CONFLICT'],
    ['SUCCEEDED', 'LIMIT_EXCEEDED'],
    ['STALE', 'OK'],
  ];
  return cases.map(([state, resultStatus]) => {
    const record = {
      id: 'req',
      taskId: 'task',
      sourceTurnId: 'turn',
      state,
      resultStatus,
      reason: state === 'STALE' ? 'HISTORICAL_TOOL_RESULT' : null,
      resultArtifactHash: null,
      call: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: '1'.repeat(64),
          edits: [
            { op: 'create', path: 'copy/main.c', expectedHash: null, content: 'int main(void) {}' },
          ],
        },
      },
    };
    const activity = new ActivityAuthority(
      { recordsForTask: () => [record] },
      {
        read() {
          throw new Error('The fixture has no file revision');
        },
      },
    );
    const entry = activity.list({ taskId: 'task' }).entries[0];
    if (!entry) throw new Error('Expected an activity entry for ' + resultStatus);
    return { state, resultStatus, displayedStatus: entry.status };
  });
}

function observeLiteralJson() {
  const text = '{"kind":"tool","title":"screwdriver"}';
  const preview = new AssistantPreview('op', false, false);
  preview.observe({ type: 'text', delta: text }, 1);
  return { publicPage: preview.read({}), recognizedAsToolAtSettlement: isTextToolEnvelope(text) };
}

async function observeRepeatedFrame() {
  const vite = await createServer({
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { mergeAssistantPreview } = await vite.ssrLoadModule(
      '/apps/desktop/src/renderer/features/chat/assistant-preview.tsx',
    );
    const base = { operationId: 'op', text: 'A', nextSequence: 1, reset: true, truncated: false };
    const suffix = { ...base, text: 'B', nextSequence: 2, reset: false };
    const once = mergeAssistantPreview(base, suffix);
    return { deliveredOnce: once.text, deliveredTwice: mergeAssistantPreview(once, suffix).text };
  } finally {
    await vite.close();
  }
}

console.log(
  JSON.stringify(
    {
      preparation: await observePreparationOnWire(),
      legacyHistory: observeLegacyHistory(),
      activity: observeActivityOutcomes(),
      literalJson: observeLiteralJson(),
      repeatedFrame: await observeRepeatedFrame(),
    },
    null,
    2,
  ),
);
