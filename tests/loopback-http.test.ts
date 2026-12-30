import { createServer } from 'node:http';
import { expect, test, vi } from 'vitest';
import { listenHttpFixture } from './helpers/loopback-http.js';

test('a busy fixture port is retried before any test request is sent', async () => {
  const server = createServer((_, response) => response.end('ready'));
  const listen = vi.spyOn(server, 'listen').mockImplementationOnce(() => {
    process.nextTick(() =>
      server.emit('error', Object.assign(new Error(), { code: 'EADDRINUSE' })),
    );
    return server;
  });
  try {
    await listenHttpFixture(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    expect(address.address).toBe('127.0.0.1');
    expect(address.port).toBeGreaterThanOrEqual(49152);
    expect(listen.mock.calls.length).toBeGreaterThanOrEqual(2);
    const response = await fetch('http://127.0.0.1:' + address.port);
    expect(await response.text()).toBe('ready');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test('unexpected listener failures reach the caller immediately', async () => {
  const server = createServer();
  const error = Object.assign(new Error('Invalid address'), { code: 'EINVAL' });
  const listen = vi.spyOn(server, 'listen').mockImplementation(() => {
    throw error;
  });
  await expect(listenHttpFixture(server)).rejects.toBe(error);
  expect(listen).toHaveBeenCalledTimes(1);
});
