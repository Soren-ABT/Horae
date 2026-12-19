import { describe, expect, it } from 'vitest';
import {
  collectModelEvidence,
  MAX_MODEL_CANDIDATE_BYTES,
} from '../packages/providers/src/evidence.js';
import { normalizeStream } from '../packages/providers/src/normalize.js';
import type { ProviderKind } from '../packages/providers/src/types.js';

const native = (provider: ProviderKind, raw: unknown) => ({ type: 'native', provider, raw });
const openaiUsage = { input_tokens: 9, output_tokens: 4, total_tokens: 13 };
const openai = (delta = '{"answer":42}') => [
  native('openai', { type: 'response.output_text.delta', delta }),
  native('openai', {
    type: 'response.completed',
    response: { status: 'completed', usage: openaiUsage, output: [] },
  }),
];
const anthropic = [
  native('anthropic', {
    type: 'message_start',
    message: {
      usage: {
        input_tokens: 9,
        output_tokens: 0,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 3,
        cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 0 },
      },
    },
  }),
  native('anthropic', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '{"answer":' },
  }),
  native('anthropic', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: '42}' },
  }),
  native('anthropic', { type: 'message_delta', delta: {}, usage: { output_tokens: 4 } }),
  native('anthropic', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 7 },
  }),
  native('anthropic', { type: 'message_stop' }),
];

describe('native model evidence replay', () => {
  it('keeps a confirmed Google usage receipt while refusing a partial tool protocol', async () => {
    const usage = { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 };
    const result = await collectModelEvidence('google', [
      native('google', {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { id: 'r', name: 'read', partialArgs: [], willContinue: true } },
              ],
            },
          },
        ],
      }),
      native('google', { candidates: [{ finishReason: 'STOP' }], usageMetadata: usage }),
    ]);
    expect(result).toMatchObject({
      terminal: true,
      nativeUsage: usage,
      hasErrors: true,
      toolProtocolError: true,
      candidateJson: null,
    });
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'rejects unpriced hosted execution/modalities in a %s text response',
    async (provider) => {
      const events =
        provider === 'openai'
          ? [
              native('openai', {
                type: 'response.completed',
                response: {
                  status: 'completed',
                  usage: openaiUsage,
                  output: [
                    { type: 'web_search_call', id: 'hosted-search' },
                    { type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] },
                  ],
                },
              }),
            ]
          : provider === 'anthropic'
            ? [
                ...anthropic.slice(0, 3),
                native('anthropic', {
                  type: 'content_block_start',
                  index: 1,
                  content_block: { type: 'server_tool_use', id: 'server-tool', name: 'web_search' },
                }),
                ...anthropic.slice(3),
              ]
            : [
                native('google', {
                  candidates: [
                    {
                      index: 0,
                      content: {
                        parts: [
                          { executableCode: { language: 'PYTHON', code: 'print(42)' } },
                          { text: '{"ok":true}' },
                        ],
                      },
                      finishReason: 'STOP',
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 4,
                    candidatesTokenCount: 2,
                    totalTokenCount: 6,
                  },
                }),
              ];
      const evidence = await collectModelEvidence(provider, events);
      expect(evidence).toMatchObject({
        terminal: true,
        responseShapeSupported: false,
        hasErrors: true,
        candidateJson: null,
      });
      expect(evidence.nativeUsage).not.toBeNull();
    },
  );

  it('rejects both the text and tool when an Anthropic client call ends with end_turn', async () => {
    const events = [...anthropic];
    events.splice(
      3,
      0,
      native('anthropic', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'call', name: 'lookup', input: {} },
      }),
    );
    expect(await collectModelEvidence('anthropic', events)).toMatchObject({
      terminal: true,
      responseShapeSupported: true,
      hasToolCalls: true,
      toolProtocolError: true,
      hasErrors: true,
      reason: 'error',
      candidateJson: null,
    });
  });

  it('derives text and usage only from native envelopes, ignoring affirmative assertions', async () => {
    const result = await collectModelEvidence('openai', [
      { type: 'text', delta: '{"forged":true}' },
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
      ...openai(),
      { type: 'runner-result', terminal: true, cost: 0, status: 'PASS' },
      { type: 'finish', reason: 'complete', usage: { totalTokens: 0 } },
    ]);
    expect(result).toMatchObject({
      terminal: true,
      hasErrors: false,
      reason: 'complete',
      candidateText: '{"answer":42}',
      candidateJson: '{"answer":42}',
      nativeUsage: openaiUsage,
    });
    expect(
      await collectModelEvidence('openai', [{ type: 'finish', reason: 'complete' }]),
    ).toMatchObject({ terminal: false, candidateJson: null });
  });

  it('overlays Anthropic cumulative delta fields without summing snapshots or losing initial usage', async () => {
    const result = await collectModelEvidence('anthropic', anthropic);
    expect(result).toMatchObject({
      terminal: true,
      candidateJson: '{"answer":42}',
      nativeUsage: {
        input_tokens: 9,
        output_tokens: 7,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 3,
        cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 0 },
      },
    });
  });

  it('allows Google trailing usage-only metadata and excludes thought text from the candidate', async () => {
    const usage = {
      promptTokenCount: 4,
      candidatesTokenCount: 2,
      thoughtsTokenCount: 3,
      totalTokenCount: 9,
    };
    const result = await collectModelEvidence('google', [
      native('google', {
        candidates: [
          {
            index: 0,
            content: { parts: [{ text: 'hidden thinking', thought: true }, { text: '{"ok":' }] },
          },
        ],
      }),
      native('google', {
        candidates: [{ index: 0, content: { parts: [{ text: 'true}' }] }, finishReason: 'STOP' }],
      }),
      native('google', { usageMetadata: usage }),
    ]);
    expect(result).toMatchObject({
      terminal: true,
      candidateJson: '{"ok":true}',
      nativeUsage: usage,
    });
  });

  it('accepts terminal OpenAI full output and rejects conflict with streamed text', async () => {
    const completed = native('openai', {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '{"full":true}' }] }],
      },
    });
    expect(await collectModelEvidence('openai', [completed])).toMatchObject({
      terminal: true,
      candidateJson: '{"full":true}',
      nativeUsage: null,
    });
    expect(await collectModelEvidence('openai', [openai()[0], completed])).toMatchObject({
      terminal: false,
      hasErrors: true,
      candidateJson: null,
    });
  });

  it('rejects mismatched provider, repeated completion and payload after completion', async () => {
    for (const events of [
      [native('anthropic', { type: 'response.completed' })],
      [...openai(), openai()[1]],
      [...openai(), native('openai', { type: 'response.output_text.delta', delta: 'late' })],
      [native('openai', { type: 'response.completed', response: { status: 'in_progress' } })],
    ])
      expect(await collectModelEvidence('openai', events)).toMatchObject({
        terminal: false,
        hasErrors: true,
        candidateJson: null,
      });
  });

  it('requires Anthropic start, terminal stop reason and the actual message_stop', async () => {
    for (const events of [
      anthropic.slice(1),
      anthropic.slice(0, -1),
      [anthropic[0], anthropic.at(-1)],
    ]) {
      expect(await collectModelEvidence('anthropic', events)).toMatchObject({
        terminal: false,
        candidateJson: null,
        nativeUsage: null,
      });
    }
  });

  it('rejects Google multiple candidates and output after a finish boundary', async () => {
    const stopped = native('google', {
      candidates: [{ index: 0, content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }],
    });
    for (const events of [
      [stopped, stopped],
      [native('google', { candidates: [{ index: 0 }, { index: 0 }] })],
    ])
      expect(await collectModelEvidence('google', events)).toMatchObject({
        terminal: false,
        hasErrors: true,
      });
  });

  it('retains original native error frames and refuses to accept later success', async () => {
    const error = {
      type: 'error',
      error: { type: 'overloaded_error', message: 'provider failure' },
    };
    async function* source() {
      yield error;
    }
    const projected = [];
    for await (const event of normalizeStream('openai', source())) projected.push(event);
    expect(projected[0]).toEqual(native('openai', error));
    expect(await collectModelEvidence('openai', [...projected, ...openai()])).toMatchObject({
      terminal: false,
      hasErrors: true,
      nativeUsage: null,
    });
  });

  it('treats recorded failures only as disqualifying, never as positive evidence', async () => {
    expect(
      await collectModelEvidence('openai', [...openai(), { type: 'finish', reason: 'cancelled' }]),
    ).toMatchObject({
      reason: 'cancelled',
      terminal: true,
      hasErrors: true,
      candidateJson: null,
      nativeUsage: openaiUsage,
    });
    expect(
      await collectModelEvidence('openai', [...openai(), { type: 'error', error: {} }]),
    ).toMatchObject({
      terminal: true,
      hasErrors: true,
      candidateJson: null,
      nativeUsage: openaiUsage,
    });
  });

  it('does not promote truncated output or a tool response into a certificate', async () => {
    expect(
      await collectModelEvidence('openai', [
        openai()[0],
        native('openai', {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: openaiUsage,
          },
        }),
      ]),
    ).toMatchObject({
      reason: 'truncated',
      terminal: true,
      candidateJson: null,
      nativeUsage: openaiUsage,
    });
    expect(
      await collectModelEvidence('openai', [
        native('openai', {
          type: 'response.completed',
          response: { status: 'completed', output: [{ type: 'function_call', name: 'finish' }] },
        }),
      ]),
    ).toMatchObject({ reason: 'tool_calls', terminal: true, candidateJson: null });
  });

  it('requires whole object JSON and bounds the candidate in bytes', async () => {
    for (const text of ['[1]', '{}{}', '```json\n{}\n```', 'plain explanation'])
      expect(await collectModelEvidence('openai', openai(text))).toMatchObject({
        terminal: true,
        candidateJson: null,
      });
    expect(
      await collectModelEvidence('openai', openai('中'.repeat(MAX_MODEL_CANDIDATE_BYTES))),
    ).toMatchObject({ terminal: false, hasErrors: true, candidateJson: null });
  });

  it('fails closed on interrupted evidence iteration and non-data accessors', async () => {
    async function* interrupted() {
      yield openai()[0];
      throw new Error('spool IO failed');
    }
    expect(await collectModelEvidence('openai', interrupted())).toMatchObject({
      terminal: false,
      hasErrors: true,
    });
    let invoked = false;
    const event = Object.defineProperty({}, 'type', {
      enumerable: true,
      get() {
        invoked = true;
        return 'native';
      },
    });
    expect(await collectModelEvidence('openai', [event])).toMatchObject({
      terminal: false,
      hasErrors: true,
    });
    expect(invoked).toBe(false);
  });
});
