import { expect, it } from 'vitest';
import { overloadDelay, rateLimitDelay } from '../packages/providers/src/rate-limit.js';

const error = {
  type: 'error',
  error: { type: 'overloaded_error', message: 'Overloaded' },
  request_id: 'offline',
};

function reject(status = 529, body: unknown = error, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers });
}

it('uses the bounded overload wait on a typed refusal, preserving the original error body', async () => {
  const response = reject();
  expect(await overloadDelay(response, 'anthropic')).toBe(1000);
  expect(await response.json()).toEqual(error);
  expect(await overloadDelay(reject(529, error, { 'Retry-After': '3' }), 'anthropic')).toBe(3000);
  expect(
    await overloadDelay(
      reject(503, error, { 'Retry-After': '2', 'x-should-retry': 'true' }),
      'anthropic',
    ),
  ).toBe(2000);
  expect(
    await overloadDelay(
      reject(503, error, { 'Retry-After': '0.2', 'x-should-retry': 'true' }),
      'anthropic',
    ),
  ).toBe(500);
});

it('will not generalize an HTTP status, timing hint, or stream to an overload refusal', async () => {
  for (const response of [
    reject(503),
    reject(503, error, { 'Retry-After': '1' }),
    reject(503, error, { 'x-should-retry': 'true' }),
    reject(502, error, { 'x-should-retry': 'true', 'Retry-After': '2' }),
    reject(529, { error: { type: 'server_error', message: 'Temporary' } }),
    reject(529, { ...error, choices: [] }),
    reject(529, { ...error, response: { output_text: 'started' } }),
    reject(529, { ...error, usage: { input_tokens: 15 } }),
    reject(529, { ...error, error: { ...error.error, code: 'not_overload' } }),
    reject(529, { ...error, error: { ...error.error, usage: { cost: 1 } } }),
    reject(529, { ...error, error: { ...error.error, message: 'quota exceeded' } }),
    reject(529, error, { 'content-type': 'text/event-stream' }),
    reject(529, error, { 'x-should-retry': 'false' }),
    reject(529, error, { 'Retry-After': '32' }),
    reject(529, error, { 'Retry-After': 'never' }),
    reject(529, error, { 'Content-Length': '26000' }),
    new Response('{"type":"error","error":{"type":"server_error","type":"overloaded_error"}}', {
      status: 529,
    }),
  ])
    expect(await overloadDelay(response, 'anthropic')).toBeNull();
  expect(await overloadDelay(reject(), 'openai')).toBeNull();
  expect(await overloadDelay(reject(), 'google')).toBeNull();
  expect(await rateLimitDelay(reject())).toBeNull();
});

it('does not resend a 429 that already reports generation or metering', async () => {
  for (const key of [
    'completion_tokens',
    'input_tokens',
    'prompt_tokens',
    'total_tokens',
    'output_text',
    'function_call',
    'billed_tokens',
    'tool_use',
    'usage_metadata',
  ]) {
    expect(
      await rateLimitDelay(reject(429, { error: { type: 'rate_limit_error' }, [key]: 1 })),
      key,
    ).toBeNull();
  }
});
