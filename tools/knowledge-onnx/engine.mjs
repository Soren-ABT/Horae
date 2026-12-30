import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INPUT_BYTES = 8192;
export const MAX_BATCH = 8;
const MAX_WINDOWS_PER_INPUT = 32;
const WEIGHTS = 'onnx/model_quantized.onnx';
const MIB = 1024 * 1024;
const sha = (data) => createHash('sha256').update(data).digest('hex');

export function validInput(text) {
  return (
    typeof text === 'string' &&
    text.length > 0 &&
    text.isWellFormed() &&
    !text.includes('\0') &&
    Buffer.byteLength(text) <= INPUT_BYTES
  );
}

function localPath(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('\0') ||
    /^[\\/]{2}/.test(value) ||
    (/^[a-z][a-z\d+.-]*:/i.test(value) &&
      !(process.platform === 'win32' && /^[a-z]:[\\/]/i.test(value)))
  ) {
    throw Error('LOCAL_DIRECTORY_REQUIRED');
  }
  return resolve(value);
}

async function localDirectory(value) {
  const directory = localPath(value);
  if (!(await lstat(directory)).isDirectory()) throw Error('LOCAL_DIRECTORY_REQUIRED');
  return localPath(await realpath(directory));
}

async function loadFiles(modelDir) {
  const root = await localDirectory(modelDir);
  const files = {};
  const digests = {};
  for (const [name, limit] of [
    ['config.json', MIB],
    ['tokenizer_config.json', MIB],
    ['tokenizer.json', 32 * MIB],
    [WEIGHTS, 512 * MIB],
  ]) {
    const path = join(root, name);
    const stat = await lstat(path);
    if (!stat.isFile() || !stat.size || stat.size > limit || (await realpath(path)) !== path) {
      throw Error('INVALID_LOCAL_MODEL_FILE');
    }
    const bytes = await readFile(path);
    if (bytes.length !== stat.size) throw Error('LOCAL_MODEL_CHANGED');
    digests[name] = sha(bytes);
    files[name] = name === WEIGHTS ? bytes : JSON.parse(bytes.toString('utf8'));
  }
  return { files, digests };
}

// The installed runtime is an operator choice. It cannot be selected by an HTTP request.
async function loadRuntime(runtimeRoot) {
  const root =
    runtimeRoot === undefined
      ? dirname(fileURLToPath(import.meta.url))
      : await localDirectory(runtimeRoot);
  const local = createRequire(join(root, 'package.json'));
  let tokenizer;
  try {
    tokenizer = local.resolve('@huggingface/tokenizers');
  } catch (error) {
    if (runtimeRoot === undefined || error.code !== 'MODULE_NOT_FOUND') throw error;
    // Also support an existing pnpm installation where only Transformers.js
    // exposes the tokenizer dependency. The model loader is never imported.
    tokenizer = createRequire(local.resolve('@huggingface/transformers')).resolve(
      '@huggingface/tokenizers',
    );
  }
  const runtime = local.resolve('onnxruntime-node');
  const version = async (file) =>
    JSON.parse(await readFile(join(dirname(file), '..', 'package.json'), 'utf8')).version;
  const versions = { tokenizer: await version(tokenizer), runtime: await version(runtime) };
  return { Tokenizer: local(tokenizer).Tokenizer, ort: local(runtime), versions };
}

function integer(value, minimum, maximum, errorCode) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw Error(errorCode);
  return value;
}

function unit(vector) {
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || !norm) throw Error('INVALID_MODEL_VECTOR');
  return Array.from(vector, (x) => x / norm);
}

// A window carries all special tokens, including the optional query instruction.
// Weight only the newly covered body tokens when combining adjacent windows.
export function* tokenWindows(ids, prefix, { cls, sep, maxTokens, overlap }) {
  const capacity = maxTokens - prefix.length - 2;
  if (capacity <= overlap || overlap < 0) throw Error('PREFIX_TOO_LONG');
  let covered = 0;
  let count = 0;
  do {
    if (++count > MAX_WINDOWS_PER_INPUT) throw Error('TOO_MANY_WINDOWS');
    const start = covered ? covered - overlap : 0;
    const end = Math.min(start + capacity, ids.length);
    yield {
      tokens: [cls, ...prefix, ...ids.slice(start, end), sep],
      weight: Math.max(1, end - covered),
    };
    covered = end;
  } while (covered < ids.length);
}

function validateSession(session, dimensions) {
  const ids = new Set(['input_ids', 'attention_mask', 'token_type_ids']);
  const output = session.outputMetadata.find((item) => item.name === 'last_hidden_state');
  if (
    !session.inputNames.includes('input_ids') ||
    !session.inputNames.includes('attention_mask') ||
    session.inputMetadata.some(
      (m) => !ids.has(m.name) || m.type !== 'int64' || m.shape.length !== 2,
    ) ||
    output?.type !== 'float32' ||
    output.shape.length !== 3 ||
    (typeof output.shape[2] === 'number' && output.shape[2] !== dimensions)
  ) {
    throw Error('UNSUPPORTED_ENCODER');
  }
}

async function forward(ort, session, windows, { dimensions, pooling, pad }) {
  const width = Math.max(...windows.map(({ tokens }) => tokens.length));
  const rows = windows.length;
  const feeds = {};
  let outputs;
  try {
    for (const name of session.inputNames) {
      const data = new BigInt64Array(rows * width);
      if (name === 'input_ids' && pad !== 0) data.fill(BigInt(pad));
      for (const [i, { tokens }] of windows.entries()) {
        if (name === 'input_ids') data.set(tokens.map(BigInt), i * width);
        if (name === 'attention_mask') data.fill(1n, i * width, i * width + tokens.length);
      }
      feeds[name] = new ort.Tensor('int64', data, [rows, width]);
    }
    outputs = await session.run(feeds, ['last_hidden_state']);
    const output = outputs.last_hidden_state;
    if (
      output?.dims.length !== 3 ||
      output.dims[0] !== rows ||
      output.dims[1] !== width ||
      output.dims[2] !== dimensions ||
      output.data.length !== rows * width * dimensions
    ) {
      throw Error('INVALID_MODEL_SHAPE');
    }
    return windows.map(({ tokens }, i) => {
      const offset = i * width * dimensions;
      const values = output.data;
      if (pooling === 'cls') return unit(values.subarray(offset, offset + dimensions));
      // The divisor of a masked mean cancels under L2 normalization.
      const sum = new Float64Array(dimensions);
      for (let row = 0; row < tokens.length; row++) {
        const start = offset + row * dimensions;
        for (let j = 0; j < dimensions; j++) sum[j] += values[start + j];
      }
      return unit(sum);
    });
  } finally {
    for (const item of Object.values(outputs ?? {})) item.dispose();
    for (const item of Object.values(feeds)) item.dispose();
  }
}

export async function createEmbeddingEngine({
  modelDir,
  modelId,
  runtimeRoot,
  encoder = 'bert',
  pooling = encoder === 'qwen3' ? 'last_token' : 'cls',
  queryPrefix = encoder === 'qwen3' ? undefined : '',
  batchSize = 1,
  threads = 2,
}) {
  integer(batchSize, 1, MAX_BATCH, 'INVALID_BATCH_SIZE');
  integer(threads, 1, 8, 'INVALID_THREAD_COUNT');
  if (!['bert', 'qwen3'].includes(encoder)) throw Error('UNSUPPORTED_ENCODER');
  if (encoder === 'qwen3' ? pooling !== 'last_token' : !['cls', 'mean'].includes(pooling))
    throw Error('INVALID_POOLING');
  if (queryPrefix !== undefined && queryPrefix !== '' && !validInput(queryPrefix))
    throw Error('INVALID_QUERY_PREFIX');
  if (
    modelId !== undefined &&
    (typeof modelId !== 'string' ||
      modelId.length > 160 ||
      !/^[\w][\w.-]*(?:\/[\w][\w.-]*)?$/.test(modelId))
  )
    throw Error('INVALID_MODEL_ID');
  if (encoder === 'qwen3') {
    const { createQwen3Engine } = await import('./qwen3.mjs');
    return createQwen3Engine(
      { modelDir, modelId, runtimeRoot, queryPrefix, batchSize, threads },
      { localDirectory, loadRuntime, sha, unit, validInput },
    );
  }
  const { files, digests } = await loadFiles(modelDir);
  const config = files['config.json'];
  const tokenConfig = files['tokenizer_config.json'];
  const tokenJson = files['tokenizer.json'];
  if (
    config.model_type !== 'bert' ||
    tokenJson.model?.type !== 'WordPiece' ||
    tokenJson.truncation ||
    tokenJson.padding ||
    !config.architectures?.includes('BertModel')
  ) {
    throw Error('UNSUPPORTED_ENCODER');
  }
  const dimensions = integer(config.hidden_size, 1, 3072, 'INVALID_DIMENSIONS');
  const maxTokens = integer(
    Math.min(512, config.max_position_embeddings, tokenConfig.model_max_length ?? 512),
    256,
    512,
    'UNSUPPORTED_CONTEXT_LENGTH',
  );
  const { Tokenizer, ort, versions } = await loadRuntime(runtimeRoot);
  const tokenizer = new Tokenizer(tokenJson, tokenConfig);
  const encode = (text) => tokenizer.encode(text, { add_special_tokens: false }).ids;
  const [cls, sep, pad] = ['cls_token', 'sep_token', 'pad_token'].map((name) =>
    integer(
      tokenizer.token_to_id(tokenConfig[name]),
      0,
      config.vocab_size - 1,
      'INVALID_SPECIAL_TOKEN',
    ),
  );
  const check = tokenizer.encode('', { add_special_tokens: true }).ids;
  if (check.length !== 2 || check[0] !== cls || check[1] !== sep || config.pad_token_id !== pad) {
    throw Error('INVALID_SPECIAL_TOKEN');
  }
  const instruction = encode(queryPrefix);
  if (instruction.length > 64) throw Error('PREFIX_TOO_LONG');
  const settings = { cls, sep, pad, maxTokens, overlap: 32, dimensions, pooling };
  const revision =
    'onnx-v1-' +
    sha(
      JSON.stringify({
        digests,
        versions,
        settings,
        batchSize,
        threads,
        queryPrefix,
      }),
    );
  // Avoid disclosing a private directory name as an API identifier.
  modelId ??= 'local-bert-' + dimensions + 'd-' + revision.slice(-16);

  // Loading the bytes avoids a model repository resolver or HTTP client entirely.
  const session = await ort.InferenceSession.create(files[WEIGHTS], {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    logSeverityLevel: 4,
  });
  delete files[WEIGHTS];
  let closing;
  let tail = Promise.resolve();
  const embed = async (texts, { inputType = 'document', signal } = {}) => {
    if (closing) throw Error('ENGINE_CLOSED');
    if (!Array.isArray(texts) || !texts.length) throw Error('INVALID_INPUT');
    const input = Array.from(texts);
    if (!input.every(validInput)) throw Error('INVALID_INPUT');
    if (inputType !== 'document' && inputType !== 'query') throw Error('INVALID_INPUT_TYPE');
    const prefix = inputType === 'query' ? instruction : [];
    const run = async () => {
      const vectors = [];
      let tokenCount = 0;
      let windowCount = 0;
      for (let start = 0; start < input.length; start += batchSize) {
        signal?.throwIfAborted();
        const group = input.slice(start, start + batchSize);
        const sums = group.map(() => new Float64Array(dimensions));
        const windows = group.flatMap((text, i) =>
          Array.from(tokenWindows(encode(text), prefix, settings), (w) => ({ ...w, i })),
        );
        for (let n = 0; n < windows.length; n += batchSize) {
          signal?.throwIfAborted();
          const batch = windows.slice(n, n + batchSize);
          const result = await forward(ort, session, batch, settings);
          signal?.throwIfAborted();
          for (const [j, { i, tokens, weight }] of batch.entries()) {
            for (let d = 0; d < dimensions; d++) sums[i][d] += result[j][d] * weight;
            tokenCount += tokens.length;
            windowCount++;
          }
        }
        vectors.push(...sums.map(unit));
      }
      return {
        vectors,
        usage: { prompt_tokens: tokenCount, total_tokens: tokenCount },
        windowCount,
      };
    };
    const pending = tail.then(run);
    tail = pending.then(
      () => {},
      () => {},
    );
    return pending;
  };
  const dispose = () => (closing ??= tail.then(() => session.release()));
  try {
    validateSession(session, dimensions);
    await embed(['Horae']);
  } catch (error) {
    await dispose();
    throw error;
  }
  return Object.freeze({ modelId, dimensions, revision, maxTokens, pooling, embed, dispose });
}
