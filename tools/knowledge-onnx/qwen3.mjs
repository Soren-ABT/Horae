import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';

// Only this self-contained community conversion has been checked. Neither the
// model path nor the graph format is selected by the embedding request.
const GRAPH = 'onnx/model_quantized.onnx';
const MIB = 1024 * 1024;
const PINNED = {
  'tokenizer.json': 'def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a',
  [GRAPH]: '87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f',
};
export const QUERY_PREFIX =
  'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:';
const EOS = 151643;
const maxTokens = 512;
const overlap = 32;
const dimensions = 1024;
const pooling = 'last_token';
const integerInputs = ['input_ids', 'attention_mask', 'position_ids'];
const pastInputs = Array.from({ length: 28 }, (_, i) => [
  'past_key_values.' + i + '.key',
  'past_key_values.' + i + '.value',
]).flat();

async function loadQwen(modelDir, { localDirectory, sha }) {
  const root = await localDirectory(modelDir);
  const files = {};
  const digests = {};
  for (const [name, limit] of [
    ['config.json', MIB],
    ['tokenizer_config.json', MIB],
    ['tokenizer.json', 32 * MIB],
    [GRAPH, 650 * MIB],
  ]) {
    if (name === GRAPH) await localDirectory(join(root, 'onnx'));
    const path = join(root, name);
    const stat = await lstat(path);
    if (!stat.isFile() || !stat.size || stat.size > limit || (await realpath(path)) !== path)
      throw Error('INVALID_LOCAL_MODEL_FILE');
    const bytes = await readFile(path);
    if (bytes.length !== stat.size) throw Error('LOCAL_MODEL_CHANGED');
    digests[name] = sha(bytes);
    if (PINNED[name] && digests[name] !== PINNED[name]) throw Error('QWEN3_FILE_MISMATCH');
    files[name] = name === GRAPH ? bytes : JSON.parse(bytes.toString('utf8'));
  }
  const config = files['config.json'];
  const tokenizer = files['tokenizer.json'];
  if (
    config.model_type !== 'qwen3' ||
    config.architectures?.length !== 1 ||
    config.architectures[0] !== 'Qwen3Model' ||
    config.hidden_size !== dimensions ||
    config.num_hidden_layers !== 28 ||
    config.num_key_value_heads !== 8 ||
    config.head_dim !== 128 ||
    config.eos_token_id !== EOS ||
    config.max_position_embeddings !== 32768 ||
    tokenizer.model?.type !== 'BPE' ||
    tokenizer.truncation ||
    tokenizer.padding
  )
    throw Error('UNSUPPORTED_ENCODER');
  return { files, digests };
}

// The tokenizer's own TemplateProcessing appends one end-of-text token.
// Preserve joint BPE encoding at the instruction/body boundary. A boundary
// token that also covers body text counts toward the body's first window.
export function* qwenWindows(encoded, prefix) {
  if (encoded.length < 2 || encoded.at(-1) !== EOS) throw Error('INVALID_SPECIAL_TOKEN');
  if (prefix.length > 64) throw Error('PREFIX_TOO_LONG');
  const bodyEnd = encoded.length - 1;
  let shared = 0;
  while (shared < prefix.length && encoded[shared] === prefix[shared]) shared++;
  let covered = 0;
  for (let i = 0; covered < bodyEnd; i++) {
    if (i >= 32) throw Error('TOO_MANY_WINDOWS');
    const instruction = i === 0 ? [] : prefix;
    const start = i === 0 ? 0 : covered - overlap;
    const end = Math.min(bodyEnd, start + maxTokens - 1 - instruction.length);
    const tokens = [...instruction, ...encoded.slice(start, end), EOS];
    yield { tokens, weight: Math.max(1, end - (covered || shared)) };
    covered = end;
  }
}

function validateSession(session) {
  const inputs = new Map(session.inputMetadata.map((entry) => [entry.name, entry]));
  const h = session.outputMetadata.find((entry) => entry.name === 'last_hidden_state');
  if (
    inputs.size !== integerInputs.length + pastInputs.length ||
    integerInputs.some((name) => {
      const input = inputs.get(name);
      return input?.type !== 'int64' || input.shape.length !== 2;
    }) ||
    pastInputs.some((name) => {
      const input = inputs.get(name);
      return (
        input?.type !== 'float32' ||
        input.shape.length !== 4 ||
        input.shape[1] !== 8 ||
        input.shape[3] !== 128
      );
    }) ||
    h?.type !== 'float32' ||
    h.shape.length !== 3 ||
    h.shape[2] !== dimensions
  )
    throw Error('UNSUPPORTED_ENCODER');
}

async function forward(ort, session, tokens, unit) {
  const n = tokens.length;
  const tensor = (values) => new ort.Tensor('int64', values, [1, n]);
  const feeds = {};
  let result;
  try {
    feeds.input_ids = tensor(BigInt64Array.from(tokens, BigInt));
    feeds.attention_mask = tensor(new BigInt64Array(n).fill(1n));
    feeds.position_ids = tensor(BigInt64Array.from(tokens, (_, i) => BigInt(i)));
    // Each window is one unpadded sequence. Never carry key/value state
    // between windows, documents, queries or callers.
    for (const name of pastInputs)
      feeds[name] = new ort.Tensor('float32', new Float32Array(0), [1, 8, 0, 128]);
    result = await session.run(feeds, ['last_hidden_state']);
    const output = result.last_hidden_state;
    if (
      output?.dims.length !== 3 ||
      output.dims[0] !== 1 ||
      output.dims[1] !== n ||
      output.dims[2] !== dimensions ||
      output.data.length !== n * dimensions
    )
      throw Error('INVALID_MODEL_SHAPE');
    return unit(output.data.subarray((n - 1) * dimensions));
  } finally {
    for (const item of Object.values(result ?? {})) item.dispose();
    for (const item of Object.values(feeds)) item.dispose();
  }
}

export async function createQwen3Engine(
  { modelDir, modelId, runtimeRoot, queryPrefix = QUERY_PREFIX, batchSize, threads },
  helpers,
) {
  if (batchSize !== 1) throw Error('QWEN3_SINGLE_WINDOW_ONLY');
  const { loadRuntime, sha, unit, validInput } = helpers;
  const { files, digests } = await loadQwen(modelDir, helpers);
  const { Tokenizer, ort, versions } = await loadRuntime(runtimeRoot);
  const tokenizer = new Tokenizer(files['tokenizer.json'], files['tokenizer_config.json']);
  const encode = (text, special) => tokenizer.encode(text, { add_special_tokens: special }).ids;
  const check = encode('', true);
  if (check.length !== 1 || check[0] !== EOS || tokenizer.token_to_id('<|endoftext|>') !== EOS)
    throw Error('INVALID_SPECIAL_TOKEN');
  const instruction = encode(queryPrefix, false);
  if (instruction.length > 64) throw Error('PREFIX_TOO_LONG');
  const settings = {
    encoder: 'qwen3-0.6b-q8-v1',
    dimensions,
    pooling,
    maxTokens,
    overlap,
    eos: EOS,
  };
  const revision =
    'onnx-v1-' +
    sha(JSON.stringify({ digests, versions, settings, batchSize, threads, queryPrefix }));
  modelId ??= 'local-qwen3-0.6b-' + dimensions + 'd-' + revision.slice(-16);
  const session = await ort.InferenceSession.create(files[GRAPH], {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    logSeverityLevel: 4,
  });
  delete files[GRAPH];
  let closing;
  let tail = Promise.resolve();
  const embed = async (texts, { inputType = 'document', signal } = {}) => {
    if (closing) throw Error('ENGINE_CLOSED');
    if (!Array.isArray(texts) || !texts.length) throw Error('INVALID_INPUT');
    const input = Array.from(texts);
    if (!input.every(validInput)) throw Error('INVALID_INPUT');
    if (inputType !== 'document' && inputType !== 'query') throw Error('INVALID_INPUT_TYPE');
    const isQuery = inputType === 'query';
    const run = async () => {
      const vectors = [];
      let tokenCount = 0;
      let windowCount = 0;
      for (const text of input) {
        signal?.throwIfAborted();
        const ids = encode(isQuery ? queryPrefix + text : text, true);
        const windows = qwenWindows(ids, isQuery ? instruction : []);
        let single;
        const sum = new Float64Array(dimensions);
        for (const { tokens, weight } of windows) {
          signal?.throwIfAborted();
          const vector = await forward(ort, session, tokens, unit);
          signal?.throwIfAborted();
          if (ids.length <= maxTokens) single = vector;
          else for (let i = 0; i < dimensions; i++) sum[i] += weight * vector[i];
          tokenCount += tokens.length;
          windowCount++;
        }
        vectors.push(single ?? unit(sum));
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
    validateSession(session);
    await embed(['Horae']);
  } catch (error) {
    await dispose();
    throw error;
  }
  return Object.freeze({ modelId, dimensions, revision, maxTokens, pooling, embed, dispose });
}
