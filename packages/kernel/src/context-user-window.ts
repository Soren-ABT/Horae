import { MIN_MODEL_INPUT_TOKENS } from '../../contracts/src/limits.js';
import { HoraeError } from '../../contracts/src/index.js';
import { historyPage, type ContextHistory } from './context-history.js';
import { messageRow } from './context-history-rows.js';
import type { ContextMaterial } from './context-materials.js';
import { DEFAULT_USER_CONTEXT_BYTES, MAX_USER_CONTEXT_BYTES } from './user-context-types.js';

/** The resource catalog stores a model window, including its completion allowance.
 * Legacy fixed-price text profiles carry an accounting ceiling, not a window. */
export function rootContextBudget(
  slot: {
    priceProfile: { unit: string; inputTokenCeiling: number };
    modelBinding: { adapterProfile: string };
    maxOutputTokens: number;
  },
  incoming?: string,
) {
  const native = slot.modelBinding.adapterProfile === 'native-client-tools-v1';
  const adaptiveHistory = native ? ('native' as const) : ('text' as const);
  const remaining = slot.priceProfile.inputTokenCeiling - slot.maxOutputTokens;
  if (
    slot.priceProfile.unit !== 'modelCalls' &&
    (!native || remaining >= DEFAULT_USER_CONTEXT_BYTES)
  ) {
    // Input and output are billed separately for these profiles. Even without
    // a model window, never admit a supplement that alone exceeds the input reserve.
    if (incoming && Buffer.byteLength(incoming) > slot.priceProfile.inputTokenCeiling)
      throw new HoraeError('CONTEXT_LIMIT', 'The new message exceeds the declared input reserve');
    return { adaptiveHistory };
  }
  if (remaining < MIN_MODEL_INPUT_TOKENS)
    throw new HoraeError('CONTEXT_LIMIT', 'The model window leaves too little room after output');
  // Native conversion adds a provider envelope, declarations and JSON escaping. The
  // final request is still metered in NativeSessionAuthority, including retained turns.
  const reserve = native ? Math.min(8192, Math.floor(remaining / 8)) : 0;
  return {
    adaptiveHistory,
    maxBytes: Math.min(
      MAX_USER_CONTEXT_BYTES,
      Math.max(MIN_MODEL_INPUT_TOKENS, remaining - reserve),
    ),
  };
}

// A native packet is embedded in a provider JSON string. Quoted code and
// backslashes can double in size even after reserving the fixed wrapper.
export function packetBytes(material: ContextMaterial, prompt: string) {
  return encodedPromptBytes(prompt, material.input.adaptiveHistory === 'native');
}

export function encodedPromptBytes(prompt: string, native: boolean) {
  return native ? Buffer.byteLength(JSON.stringify(prompt)) - 2 : Buffer.byteLength(prompt);
}

/** Two separate literal ranges. Never imply that the missing middle has been read. */
export function userHistoryExcerpts(text: string, limit: number) {
  const bytes = Buffer.from(text);
  const size = Math.min(limit, Math.floor((bytes.length - 1) / 2));
  if (size < 4) return [];
  let end = size;
  let start = bytes.length - size;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return [
    { offsetBytes: 0, content: bytes.subarray(0, end).toString('utf8') },
    { offsetBytes: start, content: bytes.subarray(start).toString('utf8') },
  ];
}

export function userHistoryWindow(history: ContextHistory, auto = false) {
  const window = history.userWindow;
  if (!window) return undefined;
  return {
    omittedCount: window.omittedCount,
    pageBytes: window.pageBytes,
    instruction: auto
      ? 'These are separate excerpts from older user messages. Do not infer omitted text. Flag missing evidence.'
      : 'Older user messages are indexed with assistant work in historyPages.messages. Excerpts are separate ranges, not complete instructions. Check relevant originals before relying on them. Use the advertised history tool or recallSources with kind message, id, expectedArtifactHash from artifactHash, offsetBytes and maxBytes up to pageBytes.',
    entries: history.messageIndex
      .filter((m) => m.role === 'user' && !history.selected.has(m.id))
      .map((m) => ({
        id: m.id,
        sequence: m.sequence,
        inputVersion: m.inputVersion,
        contractVersion: m.contractVersion,
        artifactHash: m.artifactHash,
        totalBytes: Buffer.byteLength(m.text),
        excerpts: userHistoryExcerpts(m.text, window.excerptBytes),
      })),
  };
}

function resizeDirectories(material: ContextMaterial, history: ContextHistory, limit: number) {
  const { input } = material;
  const { historyPages, messages, stages, toolResults } = history;
  historyPages.messages = historyPage(input, 'messages', messages.length, limit);
  historyPages.tools = historyPage(input, 'tools', toolResults.length, limit);
  historyPages.stages = historyPage(input, 'stages', stages.length, limit);
  const first = historyPages.messages.offset;
  const tool = historyPages.tools.offset;
  history.messageIndex = messages.slice(first, first + limit);
  history.toolIndex = toolResults.slice(tool, tool + limit);
}

export function shrinkDirectories(
  material: ContextMaterial,
  history: ContextHistory,
  render: () => string,
) {
  let prompt = '';
  for (const limit of [16, 8, 4, 2, 1]) {
    resizeDirectories(material, history, limit);
    prompt = render();
    if (packetBytes(material, prompt) <= material.maxBytes) break;
  }
  return prompt;
}

/** Restore earlier user instructions newest first, skipping an oversized paste
 * rather than treating it as a cutoff for every earlier correction. Charge the
 * actual encoded message minus the pointer it replaces in the visible directory. */
function restoreInstructions(
  material: ContextMaterial,
  history: ContextHistory,
  older: ContextHistory['messages'],
  room: number,
) {
  const window = history.userWindow!;
  const pointers = userHistoryWindow(history, material.autoFrame)!.entries;
  const credits = new Map(
    pointers.map((row) => [row.id, packetBytes(material, JSON.stringify(row))]),
  );
  let count = pointers.length;
  for (let i = older.length - 1; i >= 0; i--) {
    const message = older[i]!;
    const credit = credits.get(message.id);
    if (message.text.length > room + (credit ?? 0)) continue;
    const cost =
      packetBytes(material, JSON.stringify(messageRow(material, message))) +
      1 -
      (credit === undefined ? 0 : credit + Number(count > 1));
    if (cost > room) continue;
    history.selected.add(message.id);
    window.omittedCount--;
    if (credit !== undefined) count--;
    room -= cost;
  }
  if (!window.omittedCount) history.userWindow = undefined;
}

/** Keep active obligations, latest user input and explicit recalls verbatim. Only
 * earlier user text can move to the pageable directory. No stored record is edited. */
export function fitUserHistory(
  material: ContextMaterial,
  history: ContextHistory,
  render: () => string,
  fitLocal?: () => string,
) {
  const { maxBytes } = material;
  const { messages, selected, recalled } = history;
  const users = messages.filter((m) => m.role === 'user');
  const older = users.slice(0, -1).filter((m) => !recalled.includes(m.id));
  if (!older.length || (material.autoFrame && !material.input.adaptiveHistory)) return render();
  for (const message of older) selected.delete(message.id);
  const window = { omittedCount: older.length, excerptBytes: 0, pageBytes: 8192 };
  history.userWindow = window;
  let prompt = shrinkDirectories(material, history, render);
  // When the root text alone exceeds the window we cannot render the local
  // frame until these old inputs have been set aside. Compact that frame now
  // so any freed bytes can still restore the earlier root instructions below.
  if (fitLocal && packetBytes(material, prompt) > maxBytes) {
    prompt = fitLocal();
    // The failed probe reduced the directory to one slot. Re-open the largest
    // page which now fits so omitted inputs still have visible read pointers.
    if (packetBytes(material, prompt) <= maxBytes)
      prompt = shrinkDirectories(material, history, render);
  }
  const room = maxBytes - packetBytes(material, prompt);
  if (room < 0) return prompt;
  // Keep space for one bounded read on the following turn and for recent replies.
  window.pageBytes = Math.min(8192, Math.max(4, Math.floor((room - 512) / 2)));
  const reserve = material.input.adaptiveHistory
    ? Math.min(Math.floor(maxBytes / 5), Math.floor(room / 3))
    : Math.min(8192, Math.floor(room / 4));
  for (const size of [128, 64, 0]) {
    window.excerptBytes = size;
    prompt = render();
    if (packetBytes(material, prompt) <= maxBytes - reserve) break;
  }
  if (material.input.adaptiveHistory) {
    restoreInstructions(
      material,
      history,
      older,
      maxBytes - reserve - packetBytes(material, prompt),
    );
    return render();
  }
  // Use the encoded lengths as a lower bound before a bounded binary search. A
  // multi-megabyte transcript must not be reserialized once per old message.
  const recent = older.reverse();
  let available = maxBytes - reserve;
  let upper = 0;
  for (const message of recent) {
    available -= Buffer.byteLength(JSON.stringify(message.text));
    if (available < 0) break;
    upper++;
  }
  let kept = 0;
  const retain = (count: number) => {
    while (kept < count) selected.add(recent[kept++]!.id);
    while (kept > count) selected.delete(recent[--kept]!.id);
    window.omittedCount = older.length - count;
  };
  let lower = 0;
  while (lower < upper) {
    const count = Math.ceil((lower + upper) / 2);
    retain(count);
    const candidate = render();
    if (packetBytes(material, candidate) <= maxBytes - reserve) {
      lower = count;
      prompt = candidate;
    } else upper = count - 1;
  }
  retain(lower);
  return prompt;
}
