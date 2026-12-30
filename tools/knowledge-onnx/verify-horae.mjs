import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { createAdapter } from '../../dist/packages/providers/src/index.js';
import { collectEmbeddingEvidence } from '../../dist/packages/providers/src/embedding.js';
import { createEmbeddingEngine } from './engine.mjs';
import { generateLocalToken, startEmbeddingServer } from './server.mjs';

// Run after building Horae. Exercise the actual adapter and evidence collector
// with the real SDK transport over a temporary loopback socket. No mock response.
async function verify(language, modelDir, runtimeRoot) {
  const qwen = language === 'qwen3';
  const engine = await createEmbeddingEngine({
    modelDir,
    runtimeRoot,
    ...(qwen ? { encoder: 'qwen3' } : { queryPrefix: 'search: ' }),
  });
  const key = generateLocalToken();
  let server;
  try {
    server = await startEmbeddingServer({ engine, token: key, port: 0 });
    const config = {
      id: qwen ? 'local-qwen3' : 'local-bge',
      label: qwen ? 'Local Qwen3' : 'Local BGE',
      provider: 'openai',
      revision: 1,
      backend: { kind: 'openai-chat' },
      model: engine.modelId,
      baseUrl: server.url,
      endpointProfile: 'local',
    };
    const input = qwen
      ? ['数据库自动备份', 'library opening hours']
      : language === 'zh'
        ? ['数据库自动备份', '图书馆开放时间']
        : ['automatic database backup', 'library opening hours'];
    const wire = [];
    const adapter = createAdapter(config, {
      apiKey: key,
      fetch: (url, init) => {
        // A transport change cannot redirect the probe to a remote provider.
        assert(String(url) === server.url + '/embeddings');
        assert(init.method === 'POST' && init.redirect === 'error');
        assert(new Headers(init.headers).get('authorization') === 'Bearer ' + key);
        const body = JSON.parse(init.body);
        assert(body.model === config.model && body.encoding_format === 'float');
        assert(!Object.hasOwn(body, 'dimensions'));
        wire.push(body.input_type);
        return fetch(url, init);
      },
    });
    const tokenCounts = [];
    for (const inputType of [undefined, 'document', 'query']) {
      const stream = adapter.stream({
        prompt: 'Embed',
        maxOutputTokens: 1,
        embedding: { input, dimensions: engine.dimensions, ...(inputType && { inputType }) },
      });
      const evidence = await collectEmbeddingEvidence('openai', stream);
      assert(evidence.terminal && !evidence.hasErrors, 'Horae did not accept the local response');
      const expected = await engine.embed(input, { inputType });
      assert.deepEqual(evidence.nativeUsage, expected.usage);
      assert(
        evidence.candidateJson === JSON.stringify({ vectors: expected.vectors }),
        'The adapter and the local engine returned different embeddings',
      );
      tokenCounts.push(evidence.nativeUsage.prompt_tokens);
    }
    assert.deepEqual(wire, [undefined, 'document', 'query']);
    assert(tokenCounts[0] === tokenCounts[1] && tokenCounts[2] > tokenCounts[1]);
    console.log(
      JSON.stringify({
        language,
        dimensions: engine.dimensions,
        revision: engine.revision,
        requests: wire.length,
        tokenCounts,
        adapterMatchesDirect: true,
      }),
    );
  } finally {
    await server?.close();
    await engine.dispose();
  }
}

const { values } = parseArgs({
  options: {
    zh: { type: 'string' },
    en: { type: 'string' },
    qwen3: { type: 'string' },
    'runtime-root': { type: 'string' },
  },
});
if (!values.zh && !values.en && !values.qwen3)
  throw Error('Pass --zh, --en or --qwen3 with a supported local model directory');
for (const language of ['zh', 'en', 'qwen3']) {
  if (values[language]) await verify(language, values[language], values['runtime-root']);
}
