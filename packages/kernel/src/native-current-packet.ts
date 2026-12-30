import type { ProviderRequest } from '../../providers/src/types.js';
import { restoreObservations } from './coding-observation-layout.js';
import { restoreRecallLayout } from './coding-recall-layout.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(value: unknown) {
  if (typeof value !== 'string') return;
  try {
    const data: unknown = JSON.parse(value);
    if (record(data)) return data;
  } catch {
    // Native history can include ordinary messages instead of a task packet.
  }
}

const wireFields = {
  openai: { system: 'instructions', history: 'input' },
  anthropic: { system: 'system', history: 'messages' },
  google: { system: 'systemInstruction', history: 'contents' },
} as const;

/** Read only the native system instruction and this turn's final user packet. */
export function nativeCurrentPacket(native: NonNullable<ProviderRequest['native']>) {
  const { provider, body } = native;
  const fields = wireFields[provider];
  const system = provider === 'google' ? body.config : body;
  if (!fields || !record(system)) return;
  const instructions = system[fields.system];
  if (typeof instructions !== 'string') return;
  const history = body[fields.history];
  const current: unknown = Array.isArray(history) ? history.at(-1) : undefined;
  if (!record(current) || current.role !== 'user') return;
  let text = current.content;
  if (provider === 'google') {
    const parts = current.parts;
    if (!Array.isArray(parts) || parts.length !== 1 || !record(parts[0])) return;
    text = parts[0].text;
  }
  const user = parseRecord(text);
  if (!user) return;
  // Compaction wraps the actual task packet alongside retired-turn notes.
  const raw = 'currentPacket' in user ? parseRecord(user.currentPacket) : user;
  const view =
    raw && provider === 'openai' && raw.mode === 'coding' ? restoreRecallLayout(raw) : raw;
  const packet =
    view && provider === 'openai' && view.mode === 'coding' ? restoreObservations(view) : view;
  if (packet) return { instructions, packet };
}
