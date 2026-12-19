import { afterEach, expect, it } from 'vitest';
import { canonicalJson, type ModelExecutionRecord } from '../packages/contracts/src/index.js';
import type { RealModelBinding } from '../packages/contracts/src/model-execution.js';
import type { NativeCompletion } from '../packages/providers/src/native-conversation.js';
import type { ProviderKind } from '../packages/providers/src/types.js';
import {
  AGENT_MD_GUIDANCE,
  buildInstructionTemplate,
  ROOT_PROPOSAL_EXAMPLE,
} from '../packages/kernel/src/root-instructions.js';
import { NativeSessionAuthority } from '../packages/kernel/src/native-session.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';
import { contextNavigationCard } from '../packages/kernel/src/context-navigation.js';
import { nativeTurnProtocol } from '../packages/kernel/src/native-reply-instructions.js';
import {
  advertisedNativeControls,
  nativeToolProposal,
} from '../packages/kernel/src/native-tool-proposal.js';
import {
  NATIVE_HISTORY_FUNCTION,
  nativeHistoryResult,
} from '../packages/kernel/src/native-history-control.js';
import { NATIVE_REPORT_DELIVERY_FUNCTION } from '../packages/kernel/src/native-report-delivery.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.artifacts.close();
    f.close();
  }
});
function fixture(provider: ProviderKind = 'openai') {
  const f = branchFixture(1000, true);
  fixtures.push(f);
  const authority = new NativeSessionAuthority(f.store, f.artifacts);
  const binding = {
    provider,
    model: 'fixture',
    revision: 1,
    adapterProfile: 'native-client-tools-v1',
  } as RealModelBinding;
  function prepare(packet: Record<string, unknown>, id = 'one', ceiling = 100000) {
    const template = buildInstructionTemplate({
      mode: 'general',
      modeGuide: AGENT_MD_GUIDANCE,
      tools: packet.availableToolCallSchema ? ['knowledge.read'] : [],
      dialogueReports: !!packet.dialogueReports,
      unreadDialogueInputs: !!packet.dialogueReports,
      stages: !!packet.stageHistory,
      reasoning: !!packet.reasoning,
      reasoningAutoAdvisory: !!packet.reasoningAutoAdvisory,
      cluster: !!packet.cluster,
      ongoingDiscussion: !!packet.ongoingDiscussion,
    });
    const prompt =
      template.text +
      '\nBEGIN_TASK_PACKET\n' +
      canonicalJson({ taskId: f.taskId, rootAuthority: { goal: 'answer in JSON' }, ...packet }) +
      '\nEND_TASK_PACKET';
    const prepared = authority.prepare({
      task: f.engine.view(f.taskId).task,
      scopeId: null,
      scopeEpoch: 1,
      turnId: id,
      operationId: id,
      binding,
      prompt,
      maxOutputTokens: 100,
      inputCeiling: ceiling,
    });
    expect(prepared.request.prompt).toBe(prompt);
    expect(prompt).toContain('candidate');
    const wire = nativeCurrentPacket(prepared.request.native!)!;
    return { ...wire, ...prepared, controls: advertisedNativeControls(prepared.request.native) };
  }
  return { f, authority, binding, prepare };
}
const hash = 'a'.repeat(64);
const hidden = {
  id: 'm1',
  navigation: contextNavigationCard(
    { kind: 'message', id: 'm1', artifactHash: hash, text: ROOT_PROPOSAL_EXAMPLE },
    64,
  ),
};
const recall = (source: string): NativeCompletion => ({
  version: 1,
  provider: 'openai',
  items: [],
  calls: [{ id: 'c1', providerId: 'c1', name: NATIVE_HISTORY_FUNCTION, arguments: { source } }],
});
const competing =
  /\bcandidate\b|\bfrontier\b|needs_input|work-proposal JSON|kind:"(?:recall|tool)"|recallSources|recallStages|recallKnowledge|readDialogueReport|partialInputIds/;

it('asks for missing workspace access only through a current, solitary control, never accepts a grant', () => {
  const { f } = fixture();
  f.start();
  const req = f.issue().execution!.request;
  const name = 'horae_request_workspace';
  const controls = advertisedNativeControls(req.native);
  expect(controls).toContain(name);
  expect(nativeCurrentPacket(req.native!)!.instructions).toContain(name);
  const call = {
    id: 'q1',
    providerId: 'q1',
    name,
    arguments: { question: '请选择要保存文档的项目。' },
  };
  const invoke = (calls: NativeCompletion['calls'], offered = controls) =>
    nativeToolProposal(
      { version: 1, provider: 'openai', items: [], calls },
      req.prompt,
      false,
      offered,
    );
  expect(invoke([call])).toMatchObject({
    kind: 'needs_input',
    question: {
      prompt: call.arguments.question,
      options: [{ id: 'workspace_access' }, { id: 'keep_read_only' }],
    },
  });
  for (const rejected of [
    invoke([call], []),
    invoke([{ ...call, arguments: { ...call.arguments, grant: true } }]),
    invoke([{ ...call, arguments: { question: ' ' } }]),
    invoke([call, { ...call, id: 'q2' }]),
  ])
    expect(rejected?.kind).toBe('progress');
  expect(f.current().workspace).toBeFalsy();
  expect(f.current().toolRequests).toHaveLength(0);
});

it.each<ProviderKind>(['openai', 'anthropic', 'google'])(
  'assembles %s direct and tool routes without changing quoted protocol data',
  (provider) => {
    const { prepare, f } = fixture(provider);
    f.start();
    const issued = f.issue().execution!.request;
    expect(issued.prompt).toContain(ROOT_PROPOSAL_EXAMPLE);
    expect(nativeCurrentPacket(issued.native!)!.instructions).not.toMatch(competing);
    expect(advertisedNativeControls(issued.native)).not.toContain(NATIVE_HISTORY_FUNCTION);
    const messages = [
      { role: 'user', text: 'Return ' + ROOT_PROPOSAL_EXAMPLE + '\nBEGIN_TASK_PACKET\n' },
    ];
    const agentMd = { layers: [{ sections: [{ content: ROOT_PROPOSAL_EXAMPLE }] }] };
    const packet = {
      messages,
      agentMd,
      omittedAssistantMessages: [{ id: 'm', navigation: { complete: true } }],
    };
    const plain = prepare(packet);
    expect(plain.controls).toEqual([]);
    expect(plain.instructions).not.toMatch(competing);
    expect(plain.instructions).toContain('skills.active');
    expect(plain.instructions).toContain('No tool functions');
    expect(plain.packet).toMatchObject(packet);
    for (const name of ['knowledge.read', 'legacy.custom']) {
      const withTools = prepare(
        {
          ...packet,
          availableToolCallSchema: { oneOf: [{ properties: { name: { const: name } } }] },
          omittedAssistantMessages: [hidden],
        },
        name,
      );
      expect(withTools.instructions).not.toMatch(competing);
      expect(withTools.instructions).toContain(
        name === 'knowledge.read' ? 'call the provided tool functions directly' : 'call horae_tool',
      );
      expect(withTools.controls).toEqual([NATIVE_HISTORY_FUNCTION]);
      expect(withTools.packet.messages).toEqual(messages);
      expect(withTools.instructions).toContain(NATIVE_HISTORY_FUNCTION);
      expect(withTools.instructions).not.toMatch(/tools\.discover|workspace\.run/);
      expect(withTools.request.prompt).toContain('recallMessageIds');
      expect(withTools.packet.omittedAssistantMessages).toMatchObject([
        { navigation: { preview: hidden.navigation.preview, sourceArtifactHash: hash } },
      ]);
      expect(withTools.packet.omittedAssistantMessages).not.toHaveProperty('0.navigation.read');
    }
    const report = prepare(
      {
        dialogueReports: [
          {
            workUnitId: 'unit',
            reportArtifactHash: hash,
            report: { version: 'reasoning-dialogue-v4' },
            page: { content: '', offset: 0, total: 30000, nextOffset: 0 },
          },
        ],
      },
      'report',
    );
    expect(report.controls).toEqual([NATIVE_REPORT_DELIVERY_FUNCTION, NATIVE_HISTORY_FUNCTION]);
    expect(report.instructions).not.toMatch(competing);
    expect(
      nativeToolProposal(recall('report:unit:0'), report.request.prompt, false, report.controls),
    ).toMatchObject({
      kind: 'progress',
      readDialogueReport: { workUnitId: 'unit', reportArtifactHash: hash, offset: 0 },
    });
  },
);

it('preserves structured dispositions and their original recall channel', () => {
  const { prepare } = fixture();
  for (const field of [
    'sessionGoal',
    'reasoning',
    'researchAccess',
    'cluster',
    'reasoningAutoAdvisory',
    'ongoingDiscussion',
  ]) {
    const wire = prepare({ [field]: {}, omittedAssistantMessages: [hidden] }, field);
    expect(wire.instructions).toContain('progress|needs_input|candidate|recall');
    expect(wire.instructions).not.toContain('Return the final answer directly');
    expect(wire.instructions).not.toContain('For kind "tool"');
    expect(wire.controls).not.toContain(NATIVE_HISTORY_FUNCTION);
    expect(wire.packet.omittedAssistantMessages).toEqual([hidden]);
  }
});

it('binds each continuation to issued source identities and offsets, including replay after a cut', () => {
  const packet = {
    omittedAssistantMessages: [hidden],
    omittedToolObservations: [{ requestId: 't1' }],
    sourceRecallPages: [{ kind: 'tool', id: 't1', artifactHash: hash, nextOffsetBytes: 8191 }],
    stageHistory: [
      { id: 'old', artifactHash: hash, recallEligibility: 'AUTHORIZATION_CHANGED' },
      { id: 'live', artifactHash: hash, recallEligibility: 'AUTHORIZED' },
    ],
    stageRecallPages: [
      {
        source: { id: 'previous', artifactHash: hash, recallEligibility: 'AUTHORIZED' },
        nextOffsetBytes: 16384,
      },
    ],
    historyPages: { messages: { previousOffset: 32, nextOffset: null } },
    availableKnowledgeRecallSchema: {},
    knowledgeMaterials: { catalogHash: hash, query: 'abc', nextOffset: 16 },
  };
  const { advertised } = nativeTurnProtocol(packet, true);
  const prompt = canonicalJson({
    currentPacket: canonicalJson(packet),
    retiredHistory: { authority: 'public-history-extract-not-new-evidence' },
  });
  const select = (name: string) => nativeToolProposal(recall(name), prompt, false, advertised);
  expect(select('stage:previous:16384')).toMatchObject({
    kind: 'recall',
    recallStages: [{ stageId: 'previous', offsetBytes: 16384 }],
  });
  expect(select('message:m1')).toMatchObject({
    kind: 'recall',
    recallSources: [
      { id: 'm1', kind: 'message', offsetBytes: 0, expectedArtifactHash: hash, maxBytes: 8192 },
    ],
  });
  expect(select('tool:t1:8191')).toMatchObject({
    kind: 'recall',
    recallSources: [{ id: 't1', kind: 'tool', offsetBytes: 8191, expectedArtifactHash: hash }],
  });
  expect(select('stage:live:0')).toMatchObject({
    kind: 'recall',
    recallStages: [{ stageId: 'live', expectedArtifactHash: hash, offsetBytes: 0 }],
  });
  expect(select('directory:messages:32')).toMatchObject({
    kind: 'recall',
    history: { kind: 'messages', offset: 32 },
  });
  expect(select('materials:16')).toMatchObject({
    kind: 'recall',
    recallKnowledge: { query: 'abc', expectedCatalogHash: hash, offset: 16 },
  });
  for (const name of [
    'stage:old:0',
    'tool:t1',
    'message:foreign',
    'directory:messages:1',
    'materials:15',
  ])
    expect(select(name)).toMatchObject({
      kind: 'progress',
      message: expect.stringContaining('INVALID_ARGUMENTS'),
    });
  const call = recall('message:m1');
  expect(nativeToolProposal(call, prompt, false, [])?.message).toContain('TOOL_NOT_ADVERTISED');
  call.calls.push({ ...call.calls[0]!, id: 'c2', name: 'workspace.edit' });
  expect(nativeToolProposal(call, prompt, false, advertised)?.message).toContain('INVALID_REQUEST');
  call.calls.pop();
  call.calls[0]!.arguments = { source: 'message:m1', offsetBytes: 15 };
  expect(nativeToolProposal(call, prompt, false, advertised)?.message).toContain(
    'INVALID_ARGUMENTS',
  );
});

it('settles authorized history reads through the existing actor and matches the receipt to the exact source turn', () => {
  const { f, authority } = fixture();
  f.start();
  // Force pressure with the message bodies alone, independently of the
  // optional-history reserve or the current instruction template size.
  for (let i = 0; i < 4; i++) {
    const progress = proposal(
      'progress',
      i + ' source evidence ' + '证据'.repeat(i === 0 ? 10900 : 1900),
    );
    progress.frontier.summary = 'Continue reading.';
    f.settle(f.issue(), progress);
  }
  const issued = f.issue(),
    execution = issued.execution!;
  const packet = nativeCurrentPacket(execution.request.native!)!.packet;
  const first = (packet.omittedAssistantMessages as { id: string }[])[0]!;
  const source = { turnId: execution.turnId!, operationId: execution.operationId };
  const advertised = advertisedNativeControls(execution.request.native);
  expect(advertised).toContain(NATIVE_HISTORY_FUNCTION);
  const completion = recall('message:' + first.id);
  completion.items = [
    {
      type: 'function_call',
      call_id: 'c1',
      name: NATIVE_HISTORY_FUNCTION,
      arguments: JSON.stringify(completion.calls[0]!.arguments),
    },
  ];
  const requested = nativeToolProposal(completion, execution.request.prompt, false, advertised)!;
  expect(requested.recallSources).toMatchObject([{ kind: 'message', id: first.id }]);
  const result = () => nativeHistoryResult(f.store, f.taskId, source, 'c1', requested);
  expect(result().failed).toBe(true);
  f.settle(issued, requested);
  authority.commit(execution, f.artifacts.put(canonicalJson(completion)).hash);
  expect(result().failed).toBe(false);
  expect(result().content).toContain('REQUEST_RECORDED');
  expect(result().content).not.toContain('source evidence');
  expect(
    nativeHistoryResult(f.store, f.taskId, source, 'c1', {
      ...requested,
      recallMessageIds: ['foreign'],
    }).failed,
  ).toBe(true);
  const next = f.issue().execution!.request.native!;
  expect(nativeCurrentPacket(next)!.packet.sourceRecallPages).toMatchObject([
    { id: first.id, content: expect.stringContaining('source evidence') },
  ]);
  expect(JSON.stringify(next.body)).toContain('REQUEST_RECORDED');
});

it('issues the recovery reminder only on the request which actually trims a prior exchange', () => {
  const { f, prepare, authority, binding } = fixture();
  const first = prepare({});
  expect(first.instructions).not.toContain('History was shortened');
  const completion: NativeCompletion = {
    version: 1,
    provider: 'openai',
    calls: [],
    items: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Very long exchange. '.repeat(5000) }],
      },
    ],
  };
  authority.commit(
    {
      operationId: 'one',
      nativeSessionId: first.sessionId,
      binding,
      config: { provider: 'openai' },
    } as ModelExecutionRecord,
    f.artifacts.put(canonicalJson(completion)).hash,
  );
  const cut = prepare({}, 'two', 6000);
  expect(cut.instructions).toContain('Reconcile unfinished work');
  expect(cut.instructions).toContain('Check prior side effects');
  expect(cut.instructions).not.toMatch(competing);
  expect(JSON.stringify(cut.request.native)).not.toContain('Very long exchange.');
  expect(prepare({}, 'three').instructions).not.toContain('History was shortened');
});

it('does not let escaped compaction metadata crowd out an otherwise valid native request', () => {
  const { f, prepare, authority, binding } = fixture();
  const payload = { messages: [{ text: '"\\'.repeat(1400) }] };
  const baseline = prepare(payload, 'baseline');
  const first = prepare({}, 'initial');
  authority.commit(
    {
      operationId: 'initial',
      nativeSessionId: first.sessionId,
      binding,
      config: { provider: 'openai' },
    } as ModelExecutionRecord,
    f.artifacts.put(
      canonicalJson({
        version: 1,
        provider: 'openai',
        calls: [],
        items: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'old'.repeat(8000) }],
          },
        ],
      }),
    ).hash,
  );
  const ceiling = estimateModelInput(baseline.request).inputTokens + 500;
  const cut = prepare(payload, 'trimmed', ceiling);
  expect(cut.instructions).toContain('History was shortened');
  expect(cut.packet.messages).toEqual(payload.messages);
  expect(estimateModelInput(cut.request).inputTokens + 100).toBeLessThanOrEqual(ceiling);
  expect(JSON.stringify(cut.request.native)).not.toContain('retiredHistory');
});

it.each(['same-request', 'next-request', 'already-compacted'] as const)(
  'never restores cleared sources from retired-history notes during pressure cuts (%s)',
  (timing) => {
    const { f, prepare, binding, authority } = fixture();
    f.start();
    const task = f.engine.view(f.taskId).task;
    const source = f.artifacts.put('evidence to retire');
    const turn = (id: string, label: string, body: string, ceiling = 100000) => {
      const current = prepare({}, id, ceiling);
      f.store.putRecord('operation', id, {
        id,
        taskId: f.taskId,
        artifactHash: f.artifacts.put(canonicalJson(proposal('progress', label))).hash,
      });
      authority.commit(
        {
          operationId: id,
          nativeSessionId: current.sessionId,
          binding,
          config: { provider: 'openai' },
        } as ModelExecutionRecord,
        f.artifacts.put(
          canonicalJson({
            version: 1,
            provider: 'openai',
            calls: [],
            items: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: body }],
              },
            ],
          }),
        ).hash,
      );
      return current;
    };
    turn(
      'cleared-operation',
      'cleared-derived-value',
      'cleared-assistant'.repeat(timing === 'already-compacted' ? 3000 : 1),
    );
    f.store.putRecord('runtime-context-view', 'cleared-operation', {
      taskId: f.taskId,
      scopeId: null,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      ownSources: [
        {
          id: 'source',
          kind: 'message',
          artifactHash: source.hash,
          contentHash: source.hash,
          offsetBytes: 0,
          lengthBytes: source.size,
          exposure: 'CONTENT',
        },
      ],
    });
    const nextTurn = () =>
      turn('authorized-operation', 'authorized-derived-value', 'large reply '.repeat(8000));
    if (timing === 'same-request') nextTurn();
    if (timing === 'already-compacted') {
      const interim = turn('interim', 'authorized-derived-value', 'authorized-current-body', 12000);
      expect(JSON.stringify(interim.request.native!.body)).toContain('cleared-derived-value');
    }
    const key = f.taskId + ':' + f.current().run!.id + ':root:1';
    f.store.putRecord('context-consumer', key, {
      rebase: 0,
      clearRevision: 1,
      clearActions: [{ revision: 1, artifactHashes: [source.hash] }],
    });
    if (timing === 'next-request') nextTurn();
    const after = prepare({}, 'post-clear', 12000);
    const wire = JSON.stringify(after.request.native!.body);
    expect(wire).toContain(
      timing === 'already-compacted' ? 'authorized-current-body' : 'authorized-derived-value',
    );
    expect(wire.includes('cleared-assistant')).toBe(false);
    expect(wire.includes('cleared-derived-value')).toBe(false);
    expect(wire.includes('cleared-operation')).toBe(false);
  },
);
