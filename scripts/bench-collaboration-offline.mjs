import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';

// Deterministic SDK substitute. Only model-visible packets enter this function.
function solve(x) {
  const sum = (values) => values.reduce((a, b) => a + b, 0);
  if (x.left) return { left: sum(x.left), right: sum(x.right) };
  if (x.steps)
    return {
      balance: x.steps.reduce(
        (balance, step) => ('add' in step ? balance + step.add : balance * step.multiply),
        x.initial,
      ),
    };
  if (x.orders) {
    const latest = new Map();
    for (const [id, revision, quantity] of x.orders)
      if (!latest.has(id) || latest.get(id).revision < revision)
        latest.set(id, { revision, quantity });
    return { count: latest.size, total: sum([...latest.values()].map((row) => row.quantity)) };
  }
  const pairs = new Set();
  for (const [a, b] of x.ab)
    for (const [key, c] of x.bc) if (key === b) pairs.add(JSON.stringify([a, c]));
  return { pairs: [...pairs].sort().map((item) => JSON.parse(item)) };
}

function objectPage(value) {
  if (typeof value === 'string' && value.startsWith('{')) {
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  if (value.kind === 'object-page' && value.data)
    return JSON.parse(Buffer.from(value.data, 'base64').toString('utf8'));
  for (const part of Object.values(value)) {
    const page = objectPage(part);
    if (page) return page;
  }
}

function respond(model, kind, fields) {
  const proposal = {
    version: 1,
    kind,
    message: 'Use the original task input.',
    frontier: { summary: 'Compute the requested result', nextSteps: [], unresolved: [] },
    ...fields,
  };
  const frames = [
    { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
    {
      type: 'response.completed',
      response: {
        id: randomUUID(),
        status: 'completed',
        model,
        output: [],
        service_tier: 'default',
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          total_tokens: 6,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

export function offlineResponder() {
  const states = new Map();
  return (model, packet) => {
    const key = packet.taskId + '/' + (packet.scopeId ?? 'root');
    const state = states.get(key) ?? {};
    states.set(key, state);
    const object = packet.objects.refs.find((item) => item.label === 'task-input.json');
    if (!state.requested) {
      state.requested = true;
      return respond(model, 'tool', {
        tool: {
          name: 'objects.read',
          arguments: {
            objectId: object.id,
            version: object.version,
            offsetBytes: 0,
            maxBytes: 8192,
          },
        },
      });
    }
    state.inputs ??= objectPage(packet);
    assert(state.inputs, 'The runtime did not expose the requested input');
    if (packet.scopeId || !packet.cluster)
      return respond(model, 'candidate', { message: JSON.stringify(solve(state.inputs)) });

    const { scopes, mailbox, roles } = packet.cluster;
    const action = (cluster) => respond(model, 'cluster', { cluster });
    if (!scopes.length)
      return action({
        kind: 'spawn',
        scopeId: 'check-' + packet.taskId,
        roleId: (roles.find((role) => role.resourcePool === 'SMALL_EXECUTOR') ?? roles[0]).id,
        packet: {
          goal: 'Compute the requested JSON from task-input.json.',
          criterionIds: packet.rootAuthority.acceptanceCriteria.map((criterion) => criterion.id),
          acceptance: ['Use the original input and preserve its ordering rules.'],
          facts: [],
          obligations: [],
          artifactHashes: [object.version],
        },
        dependencies: [],
      });
    const worker = scopes[0];
    if (!worker.candidateArtifactHash)
      return action({
        kind: 'wait',
        scopeIds: [worker.id],
        mode: 'all',
        afterSequence: mailbox.throughSequence,
      });
    if (!state.inspected) {
      state.inspected = true;
      return action({ kind: 'status', scopeIds: [worker.id], offsetBytes: 0, maxBytes: 8192 });
    }
    if (!worker.resolution) {
      // Read the actual candidate through the commander's mailbox, not from the scorer.
      const status = mailbox.events.find((event) => event.type === 'STATUS');
      const entry = JSON.parse(status.page.text).find((item) => item.id === worker.id);
      assert.equal(entry.page.artifactHash, worker.candidateArtifactHash);
      state.answer = JSON.parse(entry.page.text).message;
      return action({
        kind: 'merge',
        scopeId: worker.id,
        candidateArtifactHash: worker.candidateArtifactHash,
        disposition: 'INCLUDE',
        reason: 'Incorporate the inspected worker answer.',
      });
    }
    assert.equal(worker.resolution, 'INCLUDE');
    return respond(model, 'candidate', { message: state.answer });
  };
}
