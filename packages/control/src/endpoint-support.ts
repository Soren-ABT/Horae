import { z } from 'zod';
import { ModeSchema } from '../../contracts/src/index.js';
import { type ConnectionRecord } from '../../contracts/src/connections.js';
export const CreateInput = z.strictObject({
  mode: ModeSchema,
  title: z.string().trim().min(1).max(512).optional(),
  budgetLimit: z.number().int().min(0).max(1_000_000),
});
const reasoningStartRejections = new Set([
  'VERSION_CONFLICT',
  'STALE_OWNER',
  'TASK_STOPPED',
  'USER_TASK_REQUIRED',
  'SUBMISSION_PENDING',
  'REASONING_ACTIVE',
  'REASONING_DISABLED',
  'AUTO_ADVISORY_ONLY',
  'PROFILE_MISMATCH',
  'REASONING_CALL_ALLOWANCE_REQUIRED',
  'REASONING_POOL_REQUIRED',
  'REASONING_POOL_EMPTY',
  'REASONING_BUDGET_OR_STEPS_PROTECTED',
  'REASONING_CONSUMER_STALE',
  'BUDGET_UNIT_MISMATCH',
  'RESOURCE_TASK_REQUIRED',
  'AUTO_SINGLE_ONLY',
  'REASONING_TARGET_INVALID',
  'RUN_ACTIVE',
  'RUN_PAUSED',
  'RUN_AUTH_EXPIRED',
  'RUN_POLICY_REQUIRED',
  'RUN_AUTH_REQUIRED',
  'UNRESOLVED_OPERATION',
  'UNRESOLVED_EXECUTION',
  'BUDGET_EXCEEDED',
  'TASK_LIMIT',
  'NATIVE_MODEL_BOUNDARY_REQUIRED',
  'CREDENTIAL_PROTECTION_UNAVAILABLE',
  'CREDENTIAL_UNAVAILABLE',
  'CONFIG_CHANGED',
  'SERVICE_STOPPING',
]);
/** A negative actor acknowledgement is different from an unknown transport outcome. */
export function reasoningStartRejection(error: unknown): unknown {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : error instanceof Error
        ? error.message.match(/^[A-Z][A-Z_]+/)?.[0]
        : undefined;
  return code && reasoningStartRejections.has(code)
    ? new Error('REASONING_START_REJECTED:' + code)
    : error;
}
const officialEndpoints: Record<ConnectionRecord['provider'], string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
};
export function credentialTarget(
  connection: Pick<ConnectionRecord, 'provider' | 'baseUrl'>,
): string {
  return new URL(connection.baseUrl ?? officialEndpoints[connection.provider]).href.replace(
    /\/$/,
    '',
  );
}
