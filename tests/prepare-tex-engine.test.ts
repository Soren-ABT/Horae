import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { downloadArchive } from '../scripts/prepare-tex-engine.mjs';

const url = 'https://example.invalid/engine.zip';
const bytes = Buffer.from('fixture archive');
const digest = createHash('sha256').update(bytes).digest('hex');

it('handles a transport interruption and a bounded retry-after before returning verified bytes', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '3' } }))
    .mockResolvedValueOnce(new Response(bytes));
  const wait = vi.fn();
  expect(await downloadArchive(url, digest, { request, wait })).toEqual(bytes);
  expect(wait.mock.calls).toEqual([[1000], [3000]]);
  expect(request).toHaveBeenCalledTimes(3);
});

it('stops after three consecutive connection failures', async () => {
  const request = vi.fn().mockRejectedValue(new TypeError('offline'));
  const wait = vi.fn();
  await expect(downloadArchive(url, digest, { request, wait })).rejects.toThrow('offline');
  expect(request).toHaveBeenCalledTimes(3);
  expect(wait.mock.calls).toEqual([[1000], [2000]]);
});

it.each([
  [new Response(null, { status: 404 }), 'HTTP 404'],
  [new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }), 'HTTP 429'],
  [new Response('unexpected bytes'), 'checksum mismatch'],
] as const)(
  'does not retry a permanent failure or cache invalid bytes (%s)',
  async (response, message) => {
    const request = vi.fn().mockResolvedValue(response);
    const wait = vi.fn();
    await expect(downloadArchive(url, digest, { request, wait })).rejects.toThrow(message);
    expect(request).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
  },
);
