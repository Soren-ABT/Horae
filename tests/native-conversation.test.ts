import { describe, expect, it } from 'vitest';
import {
  completedNativeItems,
  buildNativeConversation,
  NativeCompletionError,
  nativeToolWireName,
} from '../packages/providers/src/native-conversation.js';
import { buildRequest } from '../packages/providers/src/adapter.js';
import { ConnectionConfigSchema, type ProviderKind } from '../packages/providers/src/types.js';
import { nativeToolProposal } from '../packages/kernel/src/native-session.js';
import {
  bindNativeCallGrants,
  isolatedReadCalls,
  nativeToolRejection,
} from '../packages/kernel/src/native-tool-proposal.js';
import { nativeToolSchemas } from '../packages/kernel/src/tool-registry.js';
import {
  hasNativeDialogueFunction,
  nativeDialogueDeclaration,
} from '../packages/kernel/src/native-dialogue-control.js';

const call = {
  name: 'project.read',
  arguments: { path: 'README.md', offsetBytes: 0, maxBytes: 1024 },
};
const frames: Record<ProviderKind, unknown[]> = {
  openai: [
    {
      type: 'response.completed',
      response: {
        output: [
          { id: 'reason-1', type: 'reasoning', summary: [], encrypted_content: 'opaque' },
          {
            type: 'function_call',
            id: 'fc-1',
            call_id: 'c1',
            name: 'horae_tool',
            arguments: JSON.stringify({ call }),
          },
        ],
      },
    },
  ],
  anthropic: [
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'private provider state' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'signed-state' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'c1', name: 'horae_tool', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify({ call }) },
    },
    { type: 'content_block_stop', index: 1 },
  ],
  google: [
    {
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: { id: 'c1', name: 'horae_tool', args: { call } },
                thoughtSignature: 'signed-state',
              },
            ],
          },
        },
      ],
    },
  ],
};
describe('native conversation preservation', () => {
  it('checks both the frozen packet and the actual function declaration, including a legacy wrapper', () => {
    const call = { name: 'workspace.list', arguments: { cursor: 0, limit: 5 } };
    const completion = completedNativeItems('openai', [
      {
        type: 'native',
        provider: 'openai',
        raw: {
          type: 'response.completed',
          response: {
            output: [
              {
                type: 'function_call',
                call_id: 'r',
                name: 'horae_tool',
                arguments: JSON.stringify({ call }),
              },
            ],
          },
        },
      },
    ]);
    const checked = (grant: boolean, wire: string[]) => {
      const prompt = JSON.stringify({
        availableToolCallSchema: {
          oneOf: grant ? [{ properties: { name: { const: call.name } } }] : [],
        },
      });
      const record = bindNativeCallGrants(completion, {
        prompt,
        maxOutputTokens: 8,
        native: {
          provider: 'openai',
          body: { tools: wire.map((name) => ({ type: 'function', name })) },
        },
      });
      return nativeToolProposal(record, prompt);
    };
    expect(checked(true, ['workspace_list'])?.kind).toBe('tool');
    expect(checked(true, ['horae_tool'])?.kind).toBe('tool');
    expect(checked(true, [])?.message).toContain('TOOL_NOT_ADVERTISED');
    expect(checked(false, ['horae_tool'])?.message).toContain('TOOL_NOT_ADVERTISED');
  });
  it('uses the final Responses item for arguments and refuses a merely parseable or contradictory call', () => {
    const item = {
      type: 'function_call',
      id: 'item',
      call_id: 'call',
      name: 'workspace_read',
      arguments: '{}',
    };
    const start = { type: 'response.output_item.added', item };
    const args = {
      type: 'response.function_call_arguments.done',
      item_id: 'item',
      arguments: '{"path":"old"}',
    };
    const done = {
      type: 'response.output_item.done',
      item: { ...item, arguments: '{"path":"final"}' },
    };
    const terminal = (output: unknown[]) => ({
      type: 'response.completed',
      response: { status: 'completed', output },
    });
    const collect = (...frames: unknown[]) =>
      completedNativeItems(
        'openai',
        frames.map((raw) => ({ type: 'native', provider: 'openai', raw })),
      );
    expect(collect(start, args, done, terminal([done.item])).calls[0]?.arguments).toEqual({
      path: 'final',
    });
    expect(collect(start, args, terminal([])).calls[0]?.arguments).toEqual({ path: 'old' });
    expect(() =>
      collect(
        start,
        { ...args, type: 'response.function_call_arguments.delta', delta: '{}' },
        terminal([]),
      ),
    ).toThrow(NativeCompletionError);
    expect(() =>
      collect(start, done, terminal([{ ...item, arguments: '{"path":"conflict"}' }])),
    ).toThrow(NativeCompletionError);
    expect(() => collect(start, terminal([{ ...item, status: 'incomplete' }]))).toThrow(
      NativeCompletionError,
    );
    expect(() =>
      collect({ ...start, item: { ...item, providerExecuted: true } }, terminal([item])),
    ).toThrow(NativeCompletionError);
  });

  it('isolates malformed arguments only among authorized reads and preserves original call IDs', () => {
    const good = {
      type: 'function_call',
      call_id: 'r2',
      name: 'workspace_list',
      arguments: '{"cursor":0,"limit":5}',
    };
    const bad = { ...good, call_id: 'r1', arguments: '{' };
    const get = (items: unknown[]) =>
      completedNativeItems('openai', [
        {
          type: 'native',
          provider: 'openai',
          raw: {
            type: 'response.completed',
            response: { output: items },
          },
        },
      ]);
    const batch = get([bad, good]);
    const grants = ['workspace.list'];
    expect(isolatedReadCalls(batch, grants)?.map((call) => call.id)).toEqual(['r2']);
    expect(nativeToolProposal(batch, undefined, false, grants)).toMatchObject({
      kind: 'tool',
      tool: { name: 'workspace.list', arguments: { cursor: 0, limit: 5 } },
    });
    expect(JSON.parse(nativeToolRejection(batch.calls[0]!, grants, undefined))).toMatchObject({
      status: 'INVALID_ARGUMENTS',
    });
    const { toolBatchMode: _, ...historical } = batch;
    expect(nativeToolProposal(historical, undefined, false, grants)?.kind).toBe('progress');
    expect(nativeToolProposal(batch, undefined, false, [])?.kind).toBe('progress');
    expect(
      nativeToolProposal(get([bad, { ...good, name: 'workspace_edit' }]), undefined, false, [
        'workspace.list',
        'workspace.edit',
      ])?.kind,
    ).toBe('progress');
  });

  it('deduplicates repeated Google call IDs, distinguishes idless calls, and rejects partial or hosted calls', () => {
    const call = { id: 'a', name: 'workspace_list', args: { cursor: 0, limit: 2 } };
    const collect = (...calls: unknown[]) =>
      completedNativeItems('google', [
        {
          type: 'native',
          provider: 'google',
          raw: {
            candidates: [
              {
                content: { parts: calls.map((functionCall) => ({ functionCall })) },
                finishReason: 'STOP',
              },
            ],
          },
        },
      ]);
    expect(collect(call, call).calls).toHaveLength(1);
    const { id: _, ...noId } = call;
    expect(collect(noId, noId).calls.map((item) => item.id)).toEqual([
      'local-call-0',
      'local-call-1',
    ]);
    expect(() => collect(call, { ...call, args: { cursor: 1, limit: 2 } })).toThrow(
      NativeCompletionError,
    );
    expect(() => collect({ ...call, partialArgs: [] })).toThrow(NativeCompletionError);
    expect(() => collect({ ...call, providerExecuted: true })).toThrow(NativeCompletionError);
  });
  it('rejects incomplete, repeated and malformed streamed tool blocks before dispatch', () => {
    const start = {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'single', name: 'horae_tool', input: {} },
    };
    const delta = (partial_json: string) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json },
    });
    const stop = { type: 'content_block_stop', index: 0 };
    const collect = (events: unknown[]) =>
      completedNativeItems(
        'anthropic',
        events.map((raw) => ({ type: 'native', provider: 'anthropic', raw })),
      );
    expect(
      collect([start, delta('{"call":'), delta(JSON.stringify(call) + '}'), stop]).calls[0],
    ).toMatchObject({ id: 'single', arguments: { call } });
    for (const events of [
      [start, delta('{}')],
      [delta('{}'), stop],
      [start, stop, start, stop],
      [start, stop, delta('{}')],
      [
        start,
        stop,
        {
          ...start,
          index: 1,
          content_block: { ...start.content_block, input: { conflicting: true } },
        },
        { ...stop, index: 1 },
      ],
    ]) {
      expect(() => collect(events)).toThrow(NativeCompletionError);
    }
    const malformed = collect([start, delta('{'), stop]);
    expect(malformed.calls[0]?.arguments).toBe('{');
    expect(nativeToolProposal(malformed)?.kind).toBe('progress');
    const repeated = collect([start, stop, { ...start, index: 1 }, { ...stop, index: 1 }]);
    expect(repeated.calls).toHaveLength(1);
    expect(repeated.items).toHaveLength(1);
  });

  it('carries work acceptance and decisions on the normal native tool return and rejects contradictory metadata', () => {
    const coordination = {
      decision: {
        action: 'READ',
        criterionIds: [],
        reason: 'missing input',
        expectedContribution: 'inspect the source',
        estimatedCalls: 1,
        missingInputs: ['README'],
        coupledWork: false,
      },
    };
    const completion = {
      version: 1 as const,
      provider: 'openai' as const,
      items: [],
      calls: [
        { id: 'one', providerId: null, name: 'horae_tool', arguments: { call, coordination } },
      ],
    };
    expect(nativeToolProposal(completion)?.coordination).toEqual(coordination);
    expect(
      nativeToolProposal({
        ...completion,
        calls: [
          ...completion.calls,
          {
            id: 'two',
            providerId: null,
            name: 'horae_tool',
            arguments: {
              call,
              coordination: {
                ...coordination,
                decision: { ...coordination.decision, action: 'DELEGATE' },
              },
            },
          },
        ],
      })?.message,
    ).toContain('metadata must agree');
  });
  for (const provider of ['openai', 'anthropic', 'google'] as const)
    it(`pairs ${provider} native items with actual tool results`, () => {
      const completion = completedNativeItems(
        provider,
        frames[provider].map((raw) => ({ type: 'native', provider, raw })),
      );
      expect(completion.calls).toHaveLength(1);
      expect(nativeToolProposal(completion)?.tool).toEqual(call);
      const request = buildNativeConversation({
        provider,
        prompt: 'Continue',
        instructions: 'Frozen instructions',
        maxOutputTokens: 256,
        toolSchema: { type: 'object' },
        exchanges: [
          {
            user: 'Read source',
            completion,
            results: [{ callId: 'c1', content: 'Recorded source', failed: false }],
          },
        ],
      });
      const body = buildRequest(
        ConnectionConfigSchema.parse({
          id: 'test',
          label: 'test',
          provider,
          model: 'offline',
          revision: 1,
          capabilities: { streaming: true, nativeContinuation: true, tools: true, reasoning: true },
        }),
        request,
      );
      expect(JSON.stringify(body)).toContain('Recorded source');
      expect(JSON.stringify(body)).toContain(
        provider === 'openai' ? 'encrypted_content' : 'signed-state',
      );
      expect(() =>
        buildNativeConversation({
          provider,
          prompt: 'x',
          instructions: 'x',
          maxOutputTokens: 32,
          exchanges: [{ user: 'x', completion, results: [] }],
        }),
      ).toThrow('NATIVE_TOOL_RESULTS_PENDING');
      expect(() =>
        buildNativeConversation({
          provider: provider === 'openai' ? 'google' : 'openai',
          prompt: 'x',
          instructions: 'x',
          maxOutputTokens: 32,
          exchanges: [
            { user: 'x', completion, results: [{ callId: 'c1', content: 'x', failed: false }] },
          ],
        }),
      ).toThrow('NATIVE_PROVIDER_CHANGED');
    });
  it('keeps Google provider IDs absent when the original function call has none', () => {
    const completion = completedNativeItems('google', [
      {
        type: 'native',
        provider: 'google',
        raw: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: 'horae_tool', args: { call } },
                    thoughtSignature: 'opaque',
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    expect(completion.calls[0]!.providerId).toBeNull();
    const request = buildNativeConversation({
      provider: 'google',
      prompt: 'continue',
      instructions: 'x',
      maxOutputTokens: 32,
      exchanges: [
        {
          user: 'x',
          completion,
          results: [{ callId: completion.calls[0]!.id, content: 'done', failed: false }],
        },
      ],
    });
    expect(JSON.stringify(request.native!.body)).not.toContain('local-call-');
  });
  it('turns malformed arguments into a paired error without executing a tool or dropping the frontier', () => {
    const completion = completedNativeItems('openai', [
      {
        type: 'native',
        provider: 'openai',
        raw: {
          type: 'response.completed',
          response: {
            output: [
              { type: 'function_call', call_id: 'bad', name: 'horae_tool', arguments: '{broken' },
            ],
          },
        },
      },
    ]);
    const frontier = {
      summary: 'Milestone 2',
      nextSteps: ['finish'],
      unresolved: ['counterexample'],
    };
    const proposal = nativeToolProposal(
      completion,
      `BEGIN_TASK_PACKET\n${JSON.stringify({ untrustedFrontierProposal: frontier })}\nEND_TASK_PACKET`,
    )!;
    expect(proposal.kind).toBe('progress');
    expect(proposal.frontier).toEqual(frontier);
  });
});

describe('per-tool native surface', () => {
  const readCall = {
    name: 'workspace.read',
    arguments: { path: 'README.md', offsetBytes: 0, maxBytes: 1024 },
  };
  const nativeCompletion = (calls: Array<{ id: string; name: string; arguments: unknown }>) => ({
    version: 1 as const,
    provider: 'anthropic' as const,
    items: calls.map((call) => ({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: call.arguments,
    })),
    calls: calls.map((call) => ({ ...call, providerId: call.id })),
  });

  it('maps a declared tool call without the wrapper, and keeps the frontier', () => {
    const frontier = { summary: 'reading', nextSteps: [], unresolved: [] };
    const proposal = nativeToolProposal(
      nativeCompletion([{ id: 'c1', ...readCall }]),
      `BEGIN_TASK_PACKET\n${JSON.stringify({
        untrustedFrontierProposal: frontier,
        availableToolCallSchema: { oneOf: [] },
      })}\nEND_TASK_PACKET`,
      false,
      ['workspace.read'],
    )!;
    expect(proposal.kind).toBe('tool');
    expect(proposal.tool).toEqual(readCall);
    expect(proposal.frontier).toEqual(frontier);
  });

  it('reports UNKNOWN_TOOL for a name the build does not have', () => {
    const proposal = nativeToolProposal(
      nativeCompletion([{ id: 'c1', name: 'shell.exec', arguments: { argv: ['dir'] } }]),
      undefined,
      false,
      ['workspace.read'],
    )!;
    expect(proposal.kind).toBe('progress');
    expect(proposal.message).toContain('UNKNOWN_TOOL shell.exec');
  });

  it('separates a real but unadvertised tool from an unknown one', () => {
    const proposal = nativeToolProposal(
      nativeCompletion([{ id: 'c1', ...readCall }]),
      undefined,
      false,
      ['workspace.list'],
    )!;
    expect(proposal.message).toContain('TOOL_NOT_ADVERTISED workspace.read');
  });

  it('reports INVALID_ARGUMENTS with the failing field', () => {
    const proposal = nativeToolProposal(
      nativeCompletion([{ id: 'c1', name: 'workspace.read', arguments: { path: 42 } }]),
      undefined,
      false,
      ['workspace.read'],
    )!;
    expect(proposal.kind).toBe('progress');
    expect(proposal.message).toContain('INVALID_ARGUMENTS workspace.read');
    expect(proposal.message).toContain('path');
  });

  it('declares one function per tool for every provider', () => {
    const tools = nativeToolSchemas(['knowledge.search', 'workspace.read']);
    for (const provider of ['openai', 'anthropic', 'google'] as const) {
      const request = buildNativeConversation({
        provider,
        prompt: 'continue',
        instructions: 'x',
        maxOutputTokens: 32,
        exchanges: [],
        tools,
      });
      const body = request.native!.body as Record<string, unknown>;
      const declared =
        provider === 'openai'
          ? (body.tools as Array<{ name: string }>)
          : provider === 'anthropic'
            ? (body.tools as Array<{ name: string }>)
            : (body.config as { tools: Array<{ functionDeclarations: Array<{ name: string }> }> })
                .tools[0]!.functionDeclarations;
      expect(declared.map((tool) => tool.name)).toEqual(['knowledge_search', 'workspace_read']);
      expect(JSON.stringify(declared[0])).toContain('knowledgeTarget');
      expect(JSON.stringify(declared[1])).not.toContain('knowledgeTarget');
      expect(JSON.stringify(body)).not.toContain('horae_tool');
    }
  });

  it('keeps separate knowledge targets and legacy calls in batch order', () => {
    const target = { collectionId: 'my-collection', generationHash: 'f'.repeat(64) };
    const allowed = ['knowledge.search', 'workspace.read'];
    const search = {
      id: 'first',
      name: nativeToolWireName(allowed[0]!),
      arguments: { query: 'fixture', knowledgeTarget: target },
    };
    const completion = nativeCompletion([
      search,
      { id: 'second', name: 'horae_tool', arguments: { call: readCall } },
    ]);
    expect(nativeToolProposal(completion, undefined, false, allowed)).toMatchObject({
      kind: 'tool',
      tool: { name: 'knowledge.search', arguments: { query: 'fixture' } },
      toolBatch: [readCall],
      toolKnowledgeTargets: [target, null],
    });
    expect(nativeToolProposal(completion, undefined, false, ['workspace.read'])?.message).toContain(
      'TOOL_NOT_ADVERTISED knowledge.search',
    );
    const invalid = nativeCompletion([
      {
        ...search,
        arguments: { query: 'fixture', knowledgeTarget: { ...target, generationHash: 'bad' } },
      },
    ]);
    expect(nativeToolProposal(invalid, undefined, false, allowed)?.kind).toBe('progress');
  });

  it('still emits the legacy wrapper when only the envelope is supplied', () => {
    const request = buildNativeConversation({
      provider: 'openai',
      prompt: 'continue',
      instructions: 'x',
      maxOutputTokens: 32,
      exchanges: [],
      toolSchema: { oneOf: [] },
    });
    const declared = (request.native!.body as { tools: Array<{ name: string }> }).tools;
    expect(declared.map((tool) => tool.name)).toEqual(['horae_tool']);
  });

  it.each(['openai', 'anthropic', 'google'] as const)(
    'preserves the tool surface when the AUTO control accompanies a %s request',
    (provider) => {
      const request = {
        provider,
        prompt: 'continue',
        instructions: 'x',
        maxOutputTokens: 32,
        exchanges: [],
      };
      for (const surface of [
        {},
        { toolSchema: { oneOf: [] } },
        { tools: nativeToolSchemas(['workspace.read']) },
      ]) {
        const ordinary = buildNativeConversation({ ...request, ...surface });
        const offered = buildNativeConversation({
          ...request,
          ...surface,
          control: nativeDialogueDeclaration,
        });
        expect(hasNativeDialogueFunction(ordinary.native)).toBe(false);
        expect(hasNativeDialogueFunction(offered.native)).toBe(true);
        for (const name of ['horae_tool', 'workspace_read']) {
          expect(JSON.stringify(offered.native).includes(name)).toBe(
            JSON.stringify(ordinary.native).includes(name),
          );
        }
      }
    },
  );
});
