import {
  StreamMessageReader,
  StreamMessageWriter,
  createMessageConnection,
} from 'vscode-jsonrpc/node.js';

const peer = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

function event(type, data) {
  return {
    id: 'fixture-' + type,
    timestamp: '2026-11-21T00:00:00.000Z',
    parentId: null,
    type,
    data,
  };
}

peer.onRequest(async (method, params) => {
  if (/connect|ping/i.test(method)) return { protocolVersion: 4, version: 4, message: 'pong' };
  if (method === 'models.list') return { models: [{ id: 'copilot-fixture', name: 'Fixture' }] };
  if (method === 'session.create') {
    const permitted = params.tools?.availableTools ?? params.availableTools;
    if (!Array.isArray(permitted) || permitted.length || params.enableConfigDiscovery !== false)
      throw new Error('Unscoped fixture session');
    return { sessionId: params.sessionId, capabilities: {} };
  }
  if (method === 'session.sendAndWait') {
    if (params.prompt !== 'Check Copilot') throw new Error('Unexpected prompt');
    const { sessionId } = params;
    const authenticated = Object.values(process.env).includes('copilot-fixture-token');
    if (!authenticated) throw new Error('Explicit fixture authentication was not passed');
    await peer.sendNotification('session.event', {
      sessionId,
      event: event('assistant.message_delta', {
        messageId: 'fixture-message',
        deltaContent: 'Copilot ready',
      }),
    });
    await peer.sendNotification('session.event', {
      sessionId,
      event: event('assistant.usage', {
        model: 'copilot-fixture',
        inputTokens: 7,
        outputTokens: 2,
      }),
    });
    return {
      response: event('assistant.message', {
        messageId: 'fixture-message',
        content: 'Copilot ready',
      }),
      aborted: false,
    };
  }
  return {};
});
peer.listen();
