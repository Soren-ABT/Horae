import { Readable } from 'node:stream';
import {
  BedrockRuntimeClient,
  InvokeModelWithResponseStreamCommand,
  type BedrockRuntimeClientConfig,
} from '@aws-sdk/client-bedrock-runtime';
import { BedrockClient, ListFoundationModelsCommand } from '@aws-sdk/client-bedrock';
import type { ModelBackend } from '../../contracts/src/model-backend.js';
import type { NativeTransport } from './types.js';

type Bedrock = Extract<ModelBackend, { kind: 'bedrock' }>;
type AwsRequestHandler = Extract<
  NonNullable<BedrockRuntimeClientConfig['requestHandler']>,
  { handle: unknown }
>;
type AwsRequest = {
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  method: string;
  headers: Record<string, string>;
  query?: Record<string, string | string[] | null>;
  body?: unknown;
};

function awsOptions(
  backend: Bedrock,
  endpoint: string,
  apiKey: string,
  fetcher: typeof fetch,
): BedrockRuntimeClientConfig {
  const origin = new URL(endpoint).origin;
  const requestHandler: AwsRequestHandler = {
    async handle(request: AwsRequest, opts?: { abortSignal?: unknown }) {
      const address = new URL(
        request.protocol +
          '//' +
          request.hostname +
          (request.port ? ':' + request.port : '') +
          request.path,
      );
      if (address.origin !== origin) throw new Error('BEDROCK_ORIGIN_CHANGED');
      for (const [name, values] of Object.entries(request.query ?? {})) {
        for (const value of Array.isArray(values) ? values : [values]) {
          if (value !== null && value !== undefined) address.searchParams.append(name, value);
        }
      }
      const body = request.body as string | Uint8Array | undefined;
      const signal = opts?.abortSignal as AbortSignal | undefined;
      const response = await fetcher(address, {
        method: request.method,
        headers: request.headers,
        redirect: 'error',
        ...(signal ? { signal } : {}),
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : Buffer.from(body) }),
      });
      return {
        response: {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body: response.body ? Readable.fromWeb(response.body as never) : Readable.from([]),
        },
      };
    },
  };
  return {
    region: backend.region,
    endpoint,
    maxAttempts: 1,
    useFipsEndpoint: false,
    useDualstackEndpoint: false,
    ...(backend.auth === 'api-key'
      ? { token: async () => ({ token: apiKey }), authSchemePreference: ['httpBearerAuth'] }
      : {
          ...(backend.profile ? { profile: backend.profile } : {}),
          authSchemePreference: ['sigv4'],
        }),
    requestHandler,
  };
}

export function bedrockTransport(
  backend: Bedrock,
  endpoint: string,
  apiKey: string,
  fetcher: typeof fetch,
): NativeTransport {
  const sdk = new BedrockRuntimeClient(awsOptions(backend, endpoint, apiKey, fetcher));
  return async (input, signal) => {
    const { model, stream: _stream, ...body } = input;
    const response = await sdk.send(
      new InvokeModelWithResponseStreamCommand({
        modelId: String(model),
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({ ...body, anthropic_version: 'bedrock-2023-05-31' }),
      }),
      signal ? { abortSignal: signal } : {},
    );
    const source = response.body;
    if (!source) throw new Error('BEDROCK_STREAM_MISSING');
    return (async function* () {
      for await (const envelope of source) {
        signal?.throwIfAborted();
        const bytes = envelope.chunk?.bytes;
        if (!bytes || bytes.byteLength > 512 * 1024) throw new Error('BEDROCK_STREAM_FRAME');
        yield JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      }
    })();
  };
}

export async function bedrockModels(
  backend: Bedrock,
  endpoint: string,
  apiKey: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const address = endpoint.replace('bedrock-runtime.', 'bedrock.');
  const sdk = new BedrockClient(awsOptions(backend, address, apiKey, fetcher));
  try {
    const response = await sdk.send(
      new ListFoundationModelsCommand({ byProvider: 'Anthropic', byOutputModality: 'TEXT' }),
      { abortSignal: signal },
    );
    return (response.modelSummaries ?? [])
      .filter(
        (model) => model.responseStreamingSupported && model.modelLifecycle?.status !== 'LEGACY',
      )
      .flatMap((model) => (model.modelId ? [model.modelId] : []));
  } finally {
    sdk.destroy();
  }
}
