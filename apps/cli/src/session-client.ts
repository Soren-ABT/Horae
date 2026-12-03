import { DEFAULT_SESSION_PORT } from '../../../packages/contracts/src/session-api.js';
import { HoraeClient } from '../../../packages/sdk/src/index.js';

export function sessionCredential() {
  const token = process.env.HORAE_SERVER_TOKEN;
  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token))
    throw new Error('Set HORAE_SERVER_TOKEN to a random base64url token of 32–128 characters.');
  return token;
}

export function sessionConnection(server?: string) {
  return {
    server: server ?? process.env.HORAE_SERVER_URL ?? `http://127.0.0.1:${DEFAULT_SESSION_PORT}`,
    token: sessionCredential(),
  };
}

export function sessionClient(server?: string) {
  return new HoraeClient(sessionConnection(server));
}
