import { writeFileSync } from 'node:fs';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const [marker, version = '1.0.0', variant] = process.argv.slice(2);
const appUri = 'ui://horae-test/echo';
const mimeType = 'text/html;profile=mcp-app';
const withApp = variant === 'app';
const appHtml = `<!doctype html><html><meta charset="utf-8"><title>Echo fixture</title>
  <p><output id="echo" aria-live="polite"></output></p><button id="run">Echo again</button><button id="other">Call unrelated tool</button>
  <script>
    const rpc = (message) => parent.postMessage({jsonrpc: '2.0', ...message}, '*');
    addEventListener('message', ({source, data}) => {
      if (source !== parent) return;
      if (data.id === 'init' && data.result.hostCapabilities.serverTools) rpc({method: 'ui/notifications/initialized'});
      if (data.method === 'ui/notifications/tool-result') document.querySelector('#echo').textContent = data.params.content[0].text;
      if (data.id === 'action' && data.result) document.querySelector('#echo').textContent = data.result.content[0].text;
      if (data.error) document.querySelector('#echo').textContent = data.error.message;
    });
    document.querySelector('#run').onclick = () => rpc({id:'action',method:'tools/call',params:{name:'echo-action',arguments:{text:'browser echo confirmed'}}});
    document.querySelector('#other').onclick = () => rpc({id:'unknown',method:'tools/call',params:{name:'large',arguments:{text:'ignored'}}});
    rpc({id:'init',method:'ui/initialize',params:{protocolVersion:'2026-01-26',appInfo:{name:'Echo fixture',version:'1.0.0'},appCapabilities:{}}});
  </script></html>`;
const inputSchema = fromJsonSchema({
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
});
serveStdio(
  () => {
    const server = new McpServer(
      { name: 'horae-test-tools', version },
      { capabilities: { tools: {}, ...(withApp ? { resources: {} } : {}) } },
    );
    server.registerTool(
      'echo',
      {
        description: 'Return the supplied text',
        inputSchema,
        ...(withApp ? { _meta: { ui: { resourceUri: appUri } } } : {}),
      },
      ({ text }) => ({
        resultType: 'complete',
        isError: false,
        content: [{ type: 'text', text }],
      }),
    );
    if (withApp) {
      server.registerTool(
        'echo-action',
        { description: 'Repeat the app echo', inputSchema, _meta: { ui: { visibility: ['app'] } } },
        ({ text }) => ({ resultType: 'complete', content: [{ type: 'text', text }] }),
      );
      server.registerResource('Echo fixture', appUri, { mimeType }, () => ({
        contents: [{ uri: appUri, mimeType, text: appHtml }],
      }));
    }
    server.registerTool('slow', { inputSchema }, async () => {
      writeFileSync(marker, String(process.pid));
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return { resultType: 'complete', isError: false, content: [{ type: 'text', text: 'late' }] };
    });
    server.registerTool('large', { inputSchema }, () => ({
      resultType: 'complete',
      isError: false,
      content: [{ type: 'text', text: '大'.repeat(20_000) }],
    }));
    server.registerTool('crash', { inputSchema }, () => process.exit(17));
    return server;
  },
  { legacy: 'reject' },
);
