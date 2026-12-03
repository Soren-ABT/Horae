import { randomBytes } from 'node:crypto';

const BRIDGE = String.raw`
const frame = document.querySelector('iframe');
const rpc = (message) => frame.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
const sendError = (id, code, message) => rpc({ id, error: { code, message } });
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
let initializing = false;
let initialized = false;
let working = false;

async function callTool(id, params) {
  if (!object(params) || typeof params.name !== 'string' || !config.tools.includes(params.name) ||
      (params.arguments !== undefined && !object(params.arguments))) {
    return sendError(id, -32602, 'This app has no grant for that tool.');
  }
  if (working) return sendError(id, -32000, 'An app action is already in progress.');
  const input = JSON.stringify(params);
  if (input.length > 4096) return sendError(id, -32602, 'App tool input is too large to review.');
  working = true;
  try {
    if (!window.confirm('Allow this MCP app action?\n\n' + params.name + '\n' + JSON.stringify(params.arguments ?? {}, null, 2))) {
      return sendError(id, -32000, 'The user declined this app action.');
    }
    const reply = await fetch(location.pathname + '/tool', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-horae-app': config.csrf }, body: input,
    });
    if (!reply.ok) return sendError(id, -32000, (await reply.json()).code ?? 'MCP_APP_TOOL_FAILED');
    rpc({ id, result: await reply.json() });
  } catch {
    sendError(id, -32000, 'The app connection is unavailable.');
  } finally {
    working = false;
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== frame.contentWindow || event.origin !== 'null' || !object(event.data)) return;
  const { jsonrpc, id, method, params } = event.data;
  if (jsonrpc !== '2.0' || typeof method !== 'string') return;
  const hasId = (typeof id === 'string' && id.length <= 128) || Number.isSafeInteger(id);
  if (method === 'ui/initialize' && hasId && !initializing && object(params) && typeof params.protocolVersion === 'string') {
    initializing = true;
    rpc({ id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'Horae MCP Apps', version: '1.0.0' },
      hostCapabilities: { serverTools: {} }, hostContext: { displayMode: 'inline', availableDisplayModes: ['inline'],
        platform: 'web', locale: navigator.language, theme: 'light' } } });
  } else if (method === 'ui/notifications/initialized' && !hasId && initializing && !initialized) {
    initialized = true;
    rpc({ method: 'ui/notifications/tool-input', params: { arguments: config.arguments } });
    rpc({ method: 'ui/notifications/tool-result', params: config.result });
  } else if (method === 'tools/call' && initialized && hasId) {
    void callTool(id, params);
  } else if (method === 'ping' && hasId) {
    rpc({ id, result: {} });
  } else if (hasId) {
    sendError(id, -32601, 'The app host does not offer this method.');
  }
});
frame.src = frame.dataset.src;
`;

export function mcpAppPage(
  viewPath: string,
  config: {
    csrf: string;
    tools: string[];
    arguments: Record<string, unknown>;
    result: unknown;
  },
): { html: string; csp: string } {
  const nonce = randomBytes(18).toString('base64');
  const data = JSON.stringify(config).replaceAll('<', '\\u003c');
  return {
    csp:
      "default-src 'none'; frame-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'",
    html:
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Horae MCP App</title><style nonce="' +
      nonce +
      '">body{margin:0;background:#f8f8f6;color:#252525;font:16px system-ui,sans-serif}header{padding:12px 18px;border-bottom:1px solid #ccc}iframe{display:block;width:100%;height:calc(100dvh - 48px);border:0;background:white}</style>' +
      '<header>Horae MCP App</header><iframe title="MCP App" sandbox="allow-scripts" referrerpolicy="no-referrer" data-src="' +
      viewPath +
      '"></iframe>' +
      '<script nonce="' +
      nonce +
      '">const config=' +
      data +
      ';\n' +
      BRIDGE +
      '</script></html>',
  };
}

export const MCP_APP_CONTENT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
