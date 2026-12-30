import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { createEmbeddingEngine } from './engine.mjs';
import { generateLocalToken, startEmbeddingServer } from './server.mjs';

// Small, synthetic liveness probes. These are neither an evaluation split
// nor a measure of general quality.
const samples = {
  zh: {
    dimensions: 512,
    prefix: '查询相关段落：',
    documents: [
      '图书馆开放时间为每周一到周五上午九点至下午六点。',
      '本系统默认每天凌晨两点执行一次数据库备份。',
      '牛奶和黄油需要冷藏，建议放在冰箱里保存。',
    ],
    queries: ['图书馆几点开门？', '什么时候自动备份数据库？', '牛奶应当怎样储存？'],
    tail: '天文学家研究行星。'.repeat(80),
  },
  en: {
    dimensions: 384,
    prefix: 'Find relevant passages: ',
    documents: [
      'The library is open Monday through Friday from 9 a.m. to 6 p.m.',
      'Automatic database backups run at two in the morning every day.',
      'Keep milk and butter chilled in the refrigerator.',
    ],
    queries: [
      'What are the library hours?',
      'When is the database backed up?',
      'How to store milk?',
    ],
    tail: 'Astronomers study many different kinds of planets. '.repeat(85),
  },
};
const dot = (a, b) => a.reduce((n, x, i) => n + x * b[i], 0);
const rounded = (x) => Number(x.toFixed(6));

async function check(language, modelDir, runtimeRoot) {
  const sample = samples[language];
  const source = { modelDir, runtimeRoot, pooling: 'cls', batchSize: 1, threads: 2 };
  const engine = await createEmbeddingEngine(source);
  const token = generateLocalToken();
  let server;
  let results;
  let reference;
  try {
    assert.equal(engine.dimensions, sample.dimensions);
    server = await startEmbeddingServer({ engine, token, port: 0 });
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const models = await fetch(server.url + '/models', { headers });
    assert.equal(models.status, 200);
    const [model] = (await models.json()).data;
    assert.equal(model.id, engine.modelId);
    assert.equal(model.revision, engine.revision);
    const embed = async (input, input_type) => {
      const response = await fetch(server.url + '/embeddings', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: model.id, input, input_type, encoding_format: 'float' }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.object, 'list');
      assert.equal(result.model, model.id);
      assert.equal(result.data.length, input.length);
      assert(result.usage.prompt_tokens > 0);
      assert.equal(result.usage.total_tokens, result.usage.prompt_tokens);
      return result.data.map(({ object, index, embedding }, i) => {
        assert.equal(object, 'embedding');
        assert.equal(index, i);
        assert.equal(embedding.length, engine.dimensions);
        assert(Math.abs(Math.hypot(...embedding) - 1) < 1e-10);
        return embedding;
      });
    };
    const docs = await embed(sample.documents, 'document');
    const queries = await embed(sample.queries, 'query');
    const margins = queries.map((query, i) => {
      const scores = docs.map((doc) => dot(query, doc));
      return scores[i] - Math.max(...scores.filter((_, j) => j !== i));
    });
    assert(margins.every((n) => n > 0));
    reference = queries[0];
    const repeated = await engine.embed([
      ...sample.queries,
      ...sample.documents,
      ...sample.queries,
    ]);
    assert.equal(repeated.vectors.length, 9);
    assert.deepEqual(repeated.vectors[0], reference);
    assert.deepEqual(repeated.vectors.at(-1), queries.at(-1));
    const long = await engine.embed([
      sample.tail + sample.documents[0].repeat(12),
      sample.tail + sample.documents[1].repeat(12),
    ]);
    assert(long.windowCount >= 4);
    assert(long.usage.prompt_tokens > 2 * engine.maxTokens);
    const tailSimilarity = dot(...long.vectors);
    assert(tailSimilarity < 0.99999);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(engine.embed(new Array(1)), /INVALID_INPUT/);
    await assert.rejects(engine.embed(['x'], { signal: controller.signal }), {
      name: 'AbortError',
    });
    results = {
      language,
      dimensions: engine.dimensions,
      revision: engine.revision,
      correctTop1: margins.length,
      smallestMargin: rounded(Math.min(...margins)),
      longWindows: long.windowCount,
      longTokens: long.usage.prompt_tokens,
      tailSimilarity: rounded(tailSimilarity),
      directMatchesHttp: true,
    };
  } finally {
    await server?.close();
    await engine.dispose();
  }
  await assert.rejects(engine.embed(['x']), /ENGINE_CLOSED/);
  const instructed = await createEmbeddingEngine({ ...source, queryPrefix: sample.prefix });
  try {
    assert.notEqual(instructed.revision, engine.revision);
    const original = await instructed.embed([sample.queries[0]]);
    const query = await instructed.embed([sample.queries[0]], { inputType: 'query' });
    assert.deepEqual(original.vectors[0], reference);
    assert(query.usage.total_tokens > original.usage.total_tokens);
    assert(dot(query.vectors[0], reference) < 0.99999);
    results.queryPrefixIsolated = true;
  } finally {
    await instructed.dispose();
  }
  const mean = await createEmbeddingEngine({ ...source, pooling: 'mean', batchSize: 2 });
  try {
    assert.notEqual(mean.revision, engine.revision);
    const short = sample.queries[0];
    const long = sample.documents[0].repeat(10);
    const one = await mean.embed([short]);
    const two = await mean.embed([long]);
    const batch = await mean.embed([short, long]);
    assert.equal(batch.windowCount, 2);
    assert.equal(batch.usage.prompt_tokens, one.usage.prompt_tokens + two.usage.prompt_tokens);
    for (const vector of batch.vectors) {
      assert.equal(vector.length, mean.dimensions);
      assert(Math.abs(Math.hypot(...vector) - 1) < 1e-10);
    }
    // Dynamic quantization may change rounding in a padded batch. Require
    // similar directions, without mistaking that for bitwise reproducibility.
    const similarity = [
      dot(one.vectors[0], batch.vectors[0]),
      dot(two.vectors[0], batch.vectors[1]),
    ];
    assert(similarity.every((value) => value > 0.95));
    results.meanBatchCosines = similarity.map(rounded);
  } finally {
    await mean.dispose();
  }
  console.log(JSON.stringify(results));
}

async function checkQwen(modelDir, runtimeRoot) {
  const engine = await createEmbeddingEngine({ modelDir, runtimeRoot, encoder: 'qwen3' });
  let server;
  const token = generateLocalToken();
  try {
    assert.equal(engine.dimensions, 1024);
    assert.equal(engine.pooling, 'last_token');
    assert.equal(engine.maxTokens, 512);
    server = await startEmbeddingServer({ engine, token, port: 0 });
    const encode = async (texts, inputType) => {
      const response = await fetch(server.url + '/embeddings', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: engine.modelId, input: texts, input_type: inputType }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.model, engine.modelId);
      const direct = await engine.embed(texts, { inputType });
      assert.deepEqual(result.usage, direct.usage);
      assert.deepEqual(
        result.data.map((e) => e.embedding),
        direct.vectors,
      );
      for (const v of direct.vectors) {
        assert.equal(v.length, 1024);
        assert(Math.abs(Math.hypot(...v) - 1) < 1e-10);
      }
      return direct;
    };
    const margins = [];
    for (const [from, to] of [
      ['zh', 'en'],
      ['en', 'zh'],
    ]) {
      const docs = await encode(samples[from].documents, 'document');
      const queries = await encode(samples[to].queries, 'query');
      for (const [i, query] of queries.vectors.entries()) {
        const scores = docs.vectors.map((doc) => dot(query, doc));
        const margin = scores[i] - Math.max(...scores.filter((_, j) => j !== i));
        assert(margin > 0);
        margins.push(margin);
      }
    }
    const plain = await engine.embed(['Where?']);
    const query = await engine.embed(['Where?'], { inputType: 'query' });
    // Joint BPE encoding of the canonical query template plus one end token.
    assert.equal(plain.usage.total_tokens, 3);
    assert.equal(query.usage.total_tokens, 22);
    assert(dot(plain.vectors[0], query.vectors[0]) < 0.99999);
    const tail = 'water '.repeat(520);
    const long = await engine.embed([
      tail + samples.en.documents[0].repeat(5),
      tail + samples.en.documents[1].repeat(5),
    ]);
    assert.equal(long.windowCount, 4);
    const tailSimilarity = dot(...long.vectors);
    assert(tailSimilarity < 0.99999);
    await assert.rejects(engine.embed(['x'], { signal: AbortSignal.abort() }), {
      name: 'AbortError',
    });
    await assert.rejects(engine.embed(['x'], { inputType: 'unknown' }), /INVALID_INPUT_TYPE/);
    console.log(
      JSON.stringify({
        encoder: 'qwen3',
        dimensions: engine.dimensions,
        revision: engine.revision,
        crossLanguageTop1: margins.length,
        smallestMargin: rounded(Math.min(...margins)),
        longWindows: long.windowCount,
        longTokens: long.usage.total_tokens,
        tailSimilarity: rounded(tailSimilarity),
        directMatchesHttp: true,
        queryPrefixIsolated: true,
      }),
    );
  } finally {
    await server?.close();
    await engine.dispose();
  }
  await assert.rejects(engine.embed(['x']), /ENGINE_CLOSED/);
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
for (const language of ['zh', 'en']) {
  if (values[language]) await check(language, values[language], values['runtime-root']);
}
if (values.qwen3) await checkQwen(values.qwen3, values['runtime-root']);
