import { expect, it } from 'vitest';
import { BrowserCommandSchema, type BrowserCommand } from '../packages/contracts/src/browser.js';
import { waitForCondition } from '../apps/desktop/src/main/browser/browser-wait.js';

const command = {
  command: 'wait',
  tabId: 'tab-0123456789abcdef',
  condition: { kind: 'text', state: 'present', text: 'Saved' },
} as const satisfies BrowserCommand;
const matched = { matched: true, detail: '已找到', documentId: 'a', url: 'https://example.org/' };

it('bounds model-provided waits and validates the requested condition', () => {
  expect(BrowserCommandSchema.parse(command)).toEqual(command);
  for (const options of [
    { stableForMs: 100, timeoutMs: 20 },
    { timeoutMs: 100000 },
    { condition: { kind: 'text', state: 'absent', text: '  ' } },
    { condition: { kind: 'url', match: 'prefix', url: 'file:///x' } },
  ]) {
    expect(BrowserCommandSchema.safeParse({ ...command, ...options }).success).toBe(false);
  }
});

it('requires consecutive matches in the same document over the stability period', async () => {
  let calls = 0;
  const result = await waitForCondition(
    { ...command, stableForMs: 80 },
    Date.now() + 5000,
    async () => {
      calls++;
      return { ...matched, documentId: calls === 1 ? 'a' : 'b', matched: calls !== 3 };
    },
  );
  expect(result.status).toBe('OK');
  expect(calls).toBe(5);
});

it('uses the earlier queue deadline even for a stalled observer and returns last evidence', async () => {
  let seen = false;
  const result = await waitForCondition(command, Date.now() + 350, async () => {
    if (seen) return new Promise(() => {});
    seen = true;
    return { ...matched, matched: false, detail: '扫描达到上限' };
  });
  expect(result).toMatchObject({
    status: 'TIMEOUT',
    message: expect.stringContaining('扫描达到上限'),
  });
});

it('stops waiting on takeover, or on shutdown during a stalled observation', async () => {
  expect((await waitForCondition(command, Date.now() + 1000, async () => null)).status).toBe(
    'DENIED',
  );
  const stop = new AbortController();
  const pending = waitForCondition(
    command,
    Date.now() + 10000,
    () => new Promise(() => {}),
    stop.signal,
  );
  stop.abort();
  expect((await pending).status).toBe('DENIED');
});
