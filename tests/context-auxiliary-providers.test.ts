import { describe, expect, it } from 'vitest';
import {
  buildRequest,
  ConnectionConfigSchema,
  createAdapter,
} from '../packages/providers/src/index.js';
import { collectModelEvidence } from '../packages/providers/src/evidence.js';
import { responseScopeMatches } from '../packages/providers/src/response-scope.js';
import { settleUsage } from '../packages/providers/src/billing.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';

const config = (provider: 'openai' | 'anthropic' | 'google') =>
  ConnectionConfigSchema.parse({
    id: 'fixture',
    label: 'Offline protocol',
    provider,
    model: 'configured-model',
    revision: 1,
  });
const response = {
  object: 'list',
  model: 'configured-model',
  data: [{ object: 'embedding', index: 0, embedding: [0.6, 0.8] }],
  usage: { prompt_tokens: 9, total_tokens: 9 },
};
describe('charged context auxiliary protocols', () => {
  it('sends the actual embedding API body and settles input-only native usage', async () => {
    let body: any,
      url = '';
    const adapter = createAdapter(config('openai'), {
      apiKey: 'offline-secret',
      fetch: async (input, init) => {
        url = String(input);
        body = JSON.parse(String(init?.body));
        return Response.json(response);
      },
    });
    const events = [];
    for await (const event of adapter.stream({
      prompt: 'not the embedding input',
      maxOutputTokens: 1,
      embedding: { input: ['measured torque'], dimensions: 2 },
    }))
      events.push(event);
    expect(url).toMatch(/\/embeddings$/);
    expect(body).toEqual({
      model: 'configured-model',
      input: ['measured torque'],
      dimensions: 2,
      encoding_format: 'float',
    });
    const evidence = await collectModelEvidence('openai', events, 'embedding-v1');
    expect(evidence).toMatchObject({ terminal: true, nativeUsage: response.usage });
    expect(JSON.parse(evidence.candidateJson!)).toEqual({ vectors: [[0.6, 0.8]] });
    expect(
      responseScopeMatches('openai', 'configured-model', events, 'microUSD', 'embedding-v1'),
    ).toBe(true);
    expect(
      responseScopeMatches('openai', 'different-model', events, 'modelCalls', 'embedding-v1'),
    ).toBe(false);
    const rate = { numerator: 1000000, denominator: 1 };
    const price = {
      id: 'fixture',
      revision: 1,
      provider: 'openai',
      model: 'configured-model',
      usageProfile: 'openai-embeddings-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'embedding-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 100,
      outputTokenCeiling: 1,
      provenance: { kind: 'test-fixture', reference: 'Synthetic fixture' },
    };
    expect(
      settleUsage(price, {
        provider: 'openai',
        model: 'configured-model',
        terminal: true,
        nativeUsage: response.usage,
        requestShape: 'embedding-v1',
      }),
    ).toMatchObject({
      status: 'KNOWN',
      costMicroUsd: 9,
      tokens: { input: '9', output: '0' },
    });
  });
  it('does not accept projected text or malformed vectors as a settled embedding response', async () => {
    for (const events of [
      [
        { type: 'text', text: '{"vectors":[[1,0]]}' },
        { type: 'finish', reason: 'complete' },
      ],
      [
        {
          type: 'native',
          provider: 'openai',
          raw: { ...response, data: [{ object: 'embedding', index: 1, embedding: [0, 0] }] },
        },
      ],
      [
        { type: 'native', provider: 'openai', raw: response },
        { type: 'error', error: {} },
      ],
    ])
      expect((await collectModelEvidence('openai', events, 'embedding-v1')).terminal).toBe(false);
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'places the physical page image in the %s provider request',
    (provider) => {
      const image = {
        artifactHash: 'a'.repeat(64),
        mimeType: 'image/jpeg' as const,
        data: '/9j/2Q==',
        width: 640,
        height: 800,
      };
      const request = { prompt: 'Read the attached table', maxOutputTokens: 1000, images: [image] };
      const body: any = buildRequest(config(provider), request);
      if (provider === 'openai')
        expect(body.input[0].content[1]).toMatchObject({
          type: 'input_image',
          image_url: 'data:image/jpeg;base64,' + image.data,
        });
      if (provider === 'anthropic')
        expect(body.messages[0].content[0]).toMatchObject({
          type: 'image',
          source: { type: 'base64', data: image.data },
        });
      if (provider === 'google')
        expect(body.contents[0].parts[1]).toMatchObject({
          inlineData: { data: image.data, mimeType: image.mimeType },
        });
      expect(estimateModelInput(request)).toMatchObject({
        method: 'utf8-plus-image-patches-v1',
        inputTokens: Buffer.byteLength(request.prompt) + 40 * 50 * 4,
      });
    },
  );
});
