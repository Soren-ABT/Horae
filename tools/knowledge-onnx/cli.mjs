import { parseArgs } from 'node:util';
import { createEmbeddingEngine } from './engine.mjs';
import { generateLocalToken, startEmbeddingServer, validLocalToken } from './server.mjs';

const usage = [
  'node cli.mjs token',
  'node cli.mjs inspect --model-dir <path> [options]',
  'node cli.mjs serve --model-dir <path> [--port 8791] [options]',
  'Options include --model <id> --encoder bert|qwen3 --pooling cls|mean|last_token',
  '                --query-prefix <text> (document inputs never use it)',
  '                --batch-size 1..8 --threads 1..8 --runtime-root <installed node project>',
  'The serve command requires a dedicated HORAE_ONNX_TOKEN from the token command.',
].join('\n');

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'token' && !args.length) {
    process.stdout.write(generateLocalToken() + '\n');
    return;
  }
  if (action === '--help' || action === '-h') {
    console.log(usage);
    return;
  }
  if (!['serve', 'inspect'].includes(action)) throw Error('INVALID_ARGUMENTS');
  const { values } = parseArgs({
    args,
    options: {
      'model-dir': { type: 'string' },
      model: { type: 'string' },
      'runtime-root': { type: 'string' },
      encoder: { type: 'string' },
      pooling: { type: 'string' },
      'query-prefix': { type: 'string' },
      threads: { type: 'string', default: '2' },
      'batch-size': { type: 'string', default: '1' },
      port: { type: 'string', default: '8791' },
    },
  });
  const token = process.env.HORAE_ONNX_TOKEN;
  if (action === 'serve' && !validLocalToken(token)) throw Error('LOCAL_TOKEN_REQUIRED');
  const port = Number(values.port);
  if (!/^\d{1,5}$/.test(values.port) || port < 1 || port > 65535) throw Error('INVALID_PORT');
  const engine = await createEmbeddingEngine({
    modelDir: values['model-dir'],
    modelId: values.model,
    runtimeRoot: values['runtime-root'],
    encoder: values.encoder,
    pooling: values.pooling,
    queryPrefix: values['query-prefix'],
    batchSize: Number(values['batch-size']),
    threads: Number(values.threads),
  });
  const { modelId, dimensions, revision, pooling, maxTokens } = engine;
  const info = { modelId, dimensions, revision, pooling, maxTokens };
  if (action === 'inspect') {
    await engine.dispose();
    console.log(JSON.stringify(info));
    return;
  }
  let server;
  try {
    server = await startEmbeddingServer({ engine, port, token });
  } catch (error) {
    await engine.dispose();
    throw error;
  }
  const stop = async () => {
    await server.close();
    await engine.dispose();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stop().catch(() => {
        process.exitCode = 1;
      });
    });
  }
  console.log(JSON.stringify({ url: server.url, ...info }));
}

main().catch((error) => {
  // Do not print supplied arguments, filesystem names, provider text or stacks.
  const reason = error?.code ?? error?.message;
  const safe =
    typeof reason === 'string' && /^[A-Z][A-Z_0-9]{1,64}$/.test(reason) ? reason : 'START_FAILED';
  console.error('Horae ONNX ' + safe);
  console.error(usage);
  process.exitCode = 1;
});
