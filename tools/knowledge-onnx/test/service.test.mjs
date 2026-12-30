import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEmbeddingEngine, tokenWindows, validInput } from '../engine.mjs';
import { generateLocalToken, startEmbeddingServer, validLocalToken } from '../server.mjs';

const stub = {
  modelId: 'fixture/bge',
  dimensions: 2,
  revision: 'test-v1',
  async embed(texts, { inputType }) {
    const vectors = texts.map(() => (inputType === 'query' ? [1, 0] : [0, 1]));
    return { vectors, usage: { prompt_tokens: texts.length, total_tokens: texts.length } };
  },
};
const valid = { model: stub.modelId, input: ['sample', '中文'] };

async function fixture(t, engine = stub) {
  const token = generateLocalToken();
  // Some Windows ephemeral ranges contain ports that Fetch refuses to use.
  let server;
  for (let attempt = 0; ; attempt++) {
    try {
      server = await startEmbeddingServer({ engine, token, port: randomInt(49152, 65536) });
      break;
    } catch (error) {
      if (attempt >= 15 || !['EACCES', 'EADDRINUSE'].includes(error.code)) throw error;
    }
  }
  t.after(() => server.close());
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const post = (body, extra = {}, path = '/embeddings') =>
    fetch(server.url + path, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  return { server, post, headers };
}

test('a dedicated token is required, with no fallback to a normal provider key', async () => {
  const a = generateLocalToken();
  assert(validLocalToken(a));
  assert.notEqual(generateLocalToken(), a);
  for (const token of [undefined, '', 'sk-invalid-test-value', 'horae-local-short', a + 'a']) {
    await assert.rejects(
      startEmbeddingServer({ engine: stub, token, port: 0 }),
      /LOCAL_TOKEN_REQUIRED/,
    );
  }
  await assert.rejects(startEmbeddingServer({ engine: stub, token: a, port: -1 }), /INVALID_PORT/);
});

test('local-only directory arguments reject URLs, network shares and unsupported settings', async () => {
  for (const modelDir of [
    'http://invalid.example',
    'file:///model',
    '//remote/x',
    '\\\\remote\\x',
    '',
  ]) {
    await assert.rejects(createEmbeddingEngine({ modelDir }), /LOCAL_DIRECTORY_REQUIRED/);
  }
  await assert.rejects(createEmbeddingEngine({ modelId: '../x' }), /INVALID_MODEL_ID/);
  await assert.rejects(createEmbeddingEngine({ pooling: 'auto' }), /INVALID_POOLING/);
  await assert.rejects(createEmbeddingEngine({ batchSize: 9 }), /INVALID_BATCH_SIZE/);
  await assert.rejects(createEmbeddingEngine({ threads: 0 }), /INVALID_THREAD_COUNT/);
});

test('CLI never echoes the operator path, local token or unknown arguments on failure', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'serve', '--model-dir', 'path-not-for-logs'], {
    env: { SystemRoot: process.env.SystemRoot, HORAE_ONNX_TOKEN: 'sk-invalid-test-value' },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /LOCAL_TOKEN_REQUIRED/);
  assert.doesNotMatch(result.stderr, /sk-invalid-test-value|path-not-for-logs/);
});

test('UTF-8 input limits count bytes and reject malformed characters', () => {
  assert(validInput('a'.repeat(8192)));
  assert(validInput('😀'.repeat(2048)));
  assert(validInput('\n'));
  for (const text of ['😀'.repeat(2049), '汉'.repeat(2731), '', '\0', '\ud800', 1, undefined]) {
    assert.equal(validInput(text), false);
  }
});

test('token windows cover the tail once by weight and carry the full instruction', () => {
  const settings = { maxTokens: 512, overlap: 32, cls: 101, sep: 102 };
  const prefix = [10, 11, 12];
  for (const length of [1, 507, 508, 982, 983, 2700, 8192]) {
    const ids = Array.from({ length }, (_, i) => i + 1000);
    const windows = Array.from(tokenWindows(ids, prefix, settings));
    const rebuilt = [];
    for (const { tokens, weight } of windows) {
      assert(tokens.length <= settings.maxTokens);
      assert.deepEqual(tokens.slice(0, 4), [101, ...prefix]);
      assert.equal(tokens.at(-1), 102);
      rebuilt.push(...tokens.slice(-weight - 1, -1));
    }
    assert.deepEqual(rebuilt, ids);
  }
  assert.throws(() => [...tokenWindows([1], Array(500).fill(10), settings)], /PREFIX_TOO_LONG/);
  assert.throws(() => [...tokenWindows(Array(30000).fill(10), [], settings)], /TOO_MANY_WINDOWS/);
});

test('native clients discover models and receive ordered float embeddings', async (t) => {
  const { server, headers, post } = await fixture(t);
  assert(server.url.startsWith('http://127.0.0.1:'));
  const models = await fetch(server.url + '/models', { headers });
  assert.equal(models.status, 200);
  const model = (await models.json()).data[0];
  assert.equal(model.id, stub.modelId);
  assert.equal(model.revision, stub.revision);
  const result = await post({ ...valid, dimensions: 2, encoding_format: 'float' });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await result.json(), {
    object: 'list',
    model: stub.modelId,
    data: [0, 1].map((index) => ({ object: 'embedding', index, embedding: [0, 1] })),
    usage: { prompt_tokens: 2, total_tokens: 2 },
  });
  const query = await post({ ...valid, input: 'one', input_type: 'query' });
  assert.deepEqual((await query.json()).data[0].embedding, [1, 0]);
  const limit = await post({ ...valid, input: Array(8).fill('a'.repeat(8192)) });
  assert.equal(limit.status, 200);
  await limit.json();
});

test('wrong credentials, browser contexts, proxies and an unexpected Host are rejected', async (t) => {
  const { server, post, headers } = await fixture(t);
  const noToken = await fetch(server.url + '/models');
  assert.equal(noToken.status, 401);
  await noToken.json();
  for (const [extra, status] of [
    [{ Authorization: 'Bearer ' + generateLocalToken() }, 401],
    [{ Authorization: 'Bearer sk-invalid-test-value' }, 401],
    [{ Origin: 'http://localhost' }, 403],
    [{ Referer: 'http://localhost' }, 403],
    [{ 'X-Forwarded-For': '127.0.0.1' }, 403],
    [{ Forwarded: 'host=localhost' }, 403],
  ]) {
    const response = await post(valid, extra);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    await response.json();
  }
  const badHost = await new Promise((resolve, reject) => {
    const request = httpRequest(
      server.url + '/models',
      {
        headers: { ...headers, Host: 'example.invalid:' + server.port },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.once('error', reject);
    request.end();
  });
  assert.equal(badHost, 403);
});

test('strict body, route, model and encoding checks precede inference', async (t) => {
  let called = 0;
  const { post } = await fixture(t, {
    ...stub,
    embed() {
      called++;
    },
  });
  for (const [body, status, header, path] of [
    ['{', 400],
    [null, 400],
    [[], 400],
    [Buffer.from([255]), 400],
    [{ ...valid, model: 'local-invalid' }, 404],
    [{ ...valid, dimensions: 1 }, 400],
    [{ ...valid, input: [] }, 400],
    [{ ...valid, input: [1] }, 400],
    [{ ...valid, input: Array(9).fill('a') }, 400],
    [{ ...valid, input: ['a'.repeat(8193)] }, 400],
    [{ ...valid, input: ['\udc00'] }, 400],
    [{ ...valid, input_type: 'simulate' }, 400],
    [{ ...valid, encoding_format: 'base64' }, 400],
    [{ ...valid, url: 'https://example.invalid' }, 400],
    [valid, 415, { 'Content-Type': 'text/plain' }],
    [valid, 415, { 'Content-Encoding': 'gzip' }],
    [valid, 404, {}, '/embeddings?x=1'],
    [valid, 404, {}, '/other'],
    [' '.repeat(410 * 1024), 413],
  ]) {
    const result = await post(body, header, path);
    assert.equal(result.status, status);
    assert.doesNotMatch(await result.text(), /sample|local-invalid|example\.invalid/);
  }
  assert.equal(called, 0);
});

test('an upload just above the body limit receives a complete 413 without inference', async (t) => {
  let calls = 0;
  const { post } = await fixture(t, {
    ...stub,
    embed() {
      calls++;
    },
  });
  for (const extra of [1, 10240, 65536]) {
    const data = JSON.stringify(valid);
    const oversized = data + ' '.repeat(400 * 1024 + extra - Buffer.byteLength(data));
    for (let n = 0; n < 4; n++) {
      const response = await post(oversized);
      assert.equal(response.status, 413);
      assert.equal((await response.json()).error.code, 'BODY_TOO_LARGE');
    }
  }
  assert.equal(calls, 0);
});

test('errors remain generic and an overloaded service rejects new work', async (t) => {
  const release = Promise.withResolvers();
  const full = Promise.withResolvers();
  let running = 0;
  const { post } = await fixture(t, {
    ...stub,
    async embed() {
      if (++running === 2) full.resolve();
      await release.promise;
      throw Error('private-text-from-backend');
    },
  });
  const first = post(valid);
  const second = post(valid);
  try {
    await full.promise;
    const overflow = await post(valid);
    assert.equal(overflow.status, 429);
    assert.equal(overflow.headers.get('retry-after'), '1');
    await overflow.json();
  } finally {
    release.resolve();
  }
  for (const response of await Promise.all([first, second])) {
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /private-text-from-backend|sample/);
  }
});
