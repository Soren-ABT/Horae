import { MAX_MODEL_CONTEXT_TOKENS } from './limits.js';
import { z } from 'zod';
import { IdentifierSchema } from './index.js';

import { RemoteEndpointSchema as EndpointSchema } from './endpoints.js';
import { ModelEndpointSchema, modelEndpointAllowed } from './endpoints.js';
import { ModelParametersSchema, modelParameterIssue } from './model-parameters.js';
import { backendUsesLoopback, ModelBackendSchema } from './model-backend.js';

const ContextTokens = z.number().int().min(1024).max(MAX_MODEL_CONTEXT_TOKENS).optional();

export const ConnectionInputSchema = z
  .strictObject({
    id: IdentifierSchema.optional(),
    label: z.string().trim().min(1).max(100),
    provider: z.enum(['openai', 'anthropic', 'google']),
    model: z.string().trim().min(1).max(200),
    contextTokens: ContextTokens,
    baseUrl: EndpointSchema.optional(),
    parameters: ModelParametersSchema.optional(),
    apiKey: z.string().min(1).max(16384).optional(),
    expectedRevision: z.number().int().min(1).optional(),
  })
  .superRefine((value, context) => {
    const issue = modelParameterIssue(value.provider, value.parameters);
    if (issue) context.addIssue({ code: 'custom', path: ['parameters'], message: issue });
  });
export type ConnectionInput = z.infer<typeof ConnectionInputSchema>;

export const ConnectionRecordFieldsSchema = z.strictObject({
  id: IdentifierSchema,
  label: z.string().min(1).max(100),
  provider: z.enum(['openai', 'anthropic', 'google']),
  model: z.string().min(1).max(200),
  contextTokens: ContextTokens,
  baseUrl: ModelEndpointSchema.optional(),
  backend: ModelBackendSchema.optional(),
  parameters: ModelParametersSchema.optional(),
  revision: z.number().int().min(1),
  credentialRef: z.string().uuid().nullable(),
  verification: z.enum(['UNTESTED', 'VERIFIED', 'FAILED']),
  deleted: z.boolean(),
});
export const ConnectionRecordSchema = ConnectionRecordFieldsSchema.refine(
  ({ baseUrl, backend }) =>
    baseUrl === undefined ? !backendUsesLoopback(backend) : modelEndpointAllowed(baseUrl, backend),
  { path: ['baseUrl'], message: 'Endpoint must match the configured model backend' },
);
export type ConnectionRecord = z.infer<typeof ConnectionRecordSchema>;

export const TestConnectionInputSchema = z.strictObject({
  connectionId: IdentifierSchema,
  expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
export type TestConnectionInput = z.infer<typeof TestConnectionInputSchema>;
export type ConnectionProbeCode =
  | 'CONNECTED'
  | 'OUTPUT_LIMIT'
  | 'AUTHENTICATION'
  | 'ACCOUNT_BUSY'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INVALID_REQUEST'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'SERVER_ERROR'
  | 'CANCELLED'
  | 'INCOMPLETE_RESPONSE'
  | 'EMPTY_RESPONSE'
  | 'RESPONSE_TOO_LARGE'
  | 'CREDENTIAL_UNAVAILABLE'
  | 'CONNECTION_CHANGED'
  | 'MODEL_MISMATCH'
  | 'UNAVAILABLE';
/** Connectivity only; no model text, credential or remote error body crosses the UI boundary. */
export interface ConnectionProbeResult {
  connectionId: string;
  revision: number;
  profile: 'short-text-connectivity-v1' | 'embedding-v1';
  status: 'SUCCESS' | 'REACHABLE' | 'FAILED' | 'CANCELLED';
  code: ConnectionProbeCode;
  elapsedMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
}
export type ConnectionSummary = Omit<ConnectionRecord, 'credentialRef' | 'deleted'> & {
  hasCredential: boolean;
};

export function connectionSummary(record: ConnectionRecord): ConnectionSummary {
  const { credentialRef, deleted: _deleted, ...publicFields } = record;
  return { ...publicFields, hasCredential: credentialRef !== null };
}
