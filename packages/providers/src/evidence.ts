import { canonicalJson } from '../../contracts/src/index.js';
import { normalizeStream } from './normalize.js';
import { collectEmbeddingEvidence } from './embedding.js';
import { ProviderKindSchema, type ProviderKind, type StopReason } from './types.js';

export const MAX_MODEL_CANDIDATE_BYTES = 64 * 1024;
export const MODEL_STREAM_LIMITS = Object.freeze({
  // Responses and Chat Completions repeat the assembled output at termination.
  // Leave room for the record header within the default 1 MiB journal page.
  maxFrameBytes: 1024 * 1024 - 64,
  maxTotalBytes: 32 * 1024 * 1024,
  maxEvents: 210_000,
});
const MAX_CHAT_RESPONSE_BYTES = 1024 * 1024;
const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024;
const ANTHROPIC_TERMINAL_REASONS = new Set([
  'end_turn',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'max_tokens',
  'model_context_window_exceeded',
  'refusal',
]);
type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;

export interface ModelEvidence {
  reason: StopReason;
  /** Valid native terminal boundary, not spool EOF or a recorder's positive assertion. */
  terminal: boolean;
  nativeUsage: unknown | null;
  candidateText: string;
  hasToolCalls?: true;
  toolProtocolError?: true;
  contextWindowExceeded?: true;
  candidateJson: string | null;
  hasErrors: boolean;
  /** Hosted tools/modalities outside the text tariff cannot silently price as plain tokens. */
  responseShapeSupported: boolean;
}

function textResponseShape(provider: ProviderKind, raw: RecordValue): boolean {
  if (provider === 'openai') {
    const response = object(raw.response);
    const items = [
      ...(raw.item === undefined ? [] : [raw.item]),
      ...(Array.isArray(response?.output) ? response.output : []),
    ];
    return items.every((value) => {
      const item = object(value);
      if (
        !item ||
        item.providerExecuted === true ||
        !['message', 'reasoning', 'function_call'].includes(String(item.type))
      )
        return false;
      return (
        item.type !== 'message' ||
        (Array.isArray(item.content) &&
          item.content.every((part) =>
            ['output_text', 'refusal'].includes(String(object(part)?.type)),
          ))
      );
    });
  }
  if (provider === 'anthropic') {
    const message = object(raw.message);
    const blocks = [
      ...(raw.content_block === undefined ? [] : [raw.content_block]),
      ...(Array.isArray(message?.content) ? message.content : []),
    ];
    return blocks.every(
      (block) =>
        object(block)?.providerExecuted !== true &&
        ['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(String(object(block)?.type)),
    );
  }
  if (!Array.isArray(raw.candidates)) return true;
  return raw.candidates.every((candidate) => {
    const parts = object(object(candidate)?.content)?.parts;
    if (parts === undefined) return true;
    return (
      Array.isArray(parts) &&
      parts.every((value) => {
        const part = object(value);
        return (
          part !== undefined &&
          object(part.functionCall)?.providerExecuted !== true &&
          Object.keys(part).every((key) =>
            ['text', 'thought', 'thoughtSignature', 'functionCall', 'partMetadata'].includes(key),
          )
        );
      })
    );
  });
}

/** Final cumulative fields replace earlier fields; never add usage snapshots. */
function overlay(previous: RecordValue, next: RecordValue): RecordValue {
  const merged: RecordValue = { ...previous };
  for (const key of Object.keys(next)) {
    const before = object(previous[key]);
    const after = object(next[key]);
    Object.defineProperty(merged, key, {
      value: before && after ? overlay(before, after) : next[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return merged;
}

/**
 * Replay bounded persisted JSON ProviderEvent envelopes. Only native envelopes can
 * establish output/terminality/usage. Text/usage/positive finish/runner-result
 * projections cannot attest anything. Recorded errors may only disqualify a result.
 * The caller verifies spool integrity and binds it to operation/provider/request.
 * This collector cannot authenticate an arbitrary externally supplied transcript.
 */
export async function collectModelEvidence(
  provider: ProviderKind,
  events: Iterable<unknown> | AsyncIterable<unknown>,
  requestShape?: string,
  chatTurn = false,
): Promise<ModelEvidence> {
  if (requestShape === 'embedding-v1') return collectEmbeddingEvidence(provider, events);
  ProviderKindSchema.parse(provider);
  const maxTextBytes = chatTurn ? MAX_CHAT_RESPONSE_BYTES : MAX_MODEL_CANDIDATE_BYTES;
  let invalid = false;
  let recordedFailure = false;
  let cancelled = false;
  let started = false;
  let ended = false;
  let nativeTerminals = 0;
  let count = 0;
  let bytes = 0;
  let textBytes = 0;
  let candidateText = '';
  let fullOpenAiText: string | undefined;
  let nativeUsage: unknown | null = null;
  let anthropicUsage: RecordValue = {};
  let anthropicStop: unknown;
  let hasErrors = false;
  let responseShapeSupported = true;
  let sawTools = false;
  let toolProtocolError = false;
  let contextWindowExceeded = false;
  let reason: StopReason = 'missing_terminal';

  async function* nativeFrames(): AsyncGenerator<unknown> {
    try {
      for await (const incoming of events) {
        if (++count > MODEL_STREAM_LIMITS.maxEvents) {
          invalid = true;
          break;
        }
        // Detach the evidence snapshot and reject getters/coercive JSON values.
        const serialized = canonicalJson(incoming);
        bytes += Buffer.byteLength(serialized);
        if (bytes > MAX_EVIDENCE_BYTES) {
          invalid = true;
          break;
        }
        const envelope = object(JSON.parse(serialized));
        if (!envelope) {
          invalid = true;
          break;
        }
        if (envelope.type === 'error') {
          recordedFailure = true;
          continue;
        }
        if (envelope.type === 'finish') {
          if (['error', 'cancelled', 'missing_terminal'].includes(String(envelope.reason))) {
            recordedFailure = true;
            cancelled ||= envelope.reason === 'cancelled';
          }
          continue;
        }
        if (envelope.type !== 'native') continue;
        const raw = object(envelope.raw);
        if (envelope.provider !== provider || !raw) {
          invalid = true;
          break;
        }
        responseShapeSupported &&= textResponseShape(provider, raw);
        if (raw.type === 'error') {
          invalid = true;
          recordedFailure = true;
          yield raw;
          continue;
        }
        if (provider === 'openai') {
          if (ended) {
            invalid = true;
            break;
          }
          if (
            ['response.completed', 'response.incomplete', 'response.failed'].includes(
              String(raw.type),
            )
          ) {
            const response = object(raw.response);
            const expected = String(raw.type).slice('response.'.length);
            if (!response || response.status !== expected) {
              invalid = true;
              break;
            }
            nativeTerminals++;
            ended = true;
            nativeUsage = response.usage ?? null;
            fullOpenAiText = terminalResponseText(response.output);
          }
        } else if (provider === 'anthropic') {
          if (ended && raw.type !== 'ping') {
            invalid = true;
            break;
          }
          if (raw.type === 'message_start') {
            if (started) {
              invalid = true;
              break;
            }
            started = true;
            const usage = object(object(raw.message)?.usage);
            if (usage) anthropicUsage = overlay(anthropicUsage, usage);
          } else if (raw.type !== 'ping' && !started) {
            invalid = true;
            break;
          }
          if (raw.type === 'message_delta') {
            const delta = object(raw.delta);
            if (delta?.stop_reason !== undefined && delta.stop_reason !== null) {
              if (anthropicStop !== undefined && anthropicStop !== delta.stop_reason)
                toolProtocolError = true;
              anthropicStop = delta.stop_reason;
            }
            const usage = object(raw.usage);
            if (usage) anthropicUsage = overlay(anthropicUsage, usage);
          }
          if (raw.type === 'message_stop') {
            if (!ANTHROPIC_TERMINAL_REASONS.has(String(anthropicStop))) {
              invalid = true;
              break;
            }
            ended = true;
            nativeTerminals++;
            nativeUsage = Object.keys(anthropicUsage).length ? anthropicUsage : null;
          }
        } else {
          const candidates = raw.candidates === undefined ? [] : raw.candidates;
          if (!Array.isArray(candidates) || candidates.length > 1) {
            invalid = true;
            break;
          }
          const feedback = object(raw.promptFeedback);
          const blocked =
            feedback?.blockReason && feedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED';
          if (ended && (candidates.length > 0 || blocked)) {
            invalid = true;
            break;
          }
          if (raw.usageMetadata !== undefined) nativeUsage = raw.usageMetadata;
          const candidate = object(candidates[0]);
          if (candidate && candidate.index !== undefined && candidate.index !== 0) {
            invalid = true;
            break;
          }
          if (blocked || typeof candidate?.finishReason === 'string') {
            ended = true;
            nativeTerminals++;
          }
        }
        yield raw;
      }
    } catch {
      invalid = true;
    }
  }

  for await (const event of normalizeStream(provider, nativeFrames())) {
    if (event.type === 'error') {
      if (event.toolProtocolError) toolProtocolError = true;
      // A native response.failed can still have valid terminal usage. Standalone
      // error frames are already invalidated in nativeFrames and cannot attest it.
      else if (event.error.code === 'CONTEXT_WINDOW_EXCEEDED') contextWindowExceeded = true;
      else hasErrors = true;
    }
    if (event.type === 'tool') sawTools = true;
    if (event.type === 'text') {
      textBytes += Buffer.byteLength(event.delta);
      if (textBytes <= maxTextBytes) candidateText += event.delta;
      else invalid = true;
    }
    if (event.type === 'finish') reason = event.reason;
  }
  if (fullOpenAiText !== undefined) {
    if (Buffer.byteLength(fullOpenAiText) > maxTextBytes) invalid = true;
    else if (candidateText && candidateText !== fullOpenAiText) invalid = true;
    else candidateText = fullOpenAiText;
  }
  if (provider === 'anthropic' && sawTools && reason === 'complete') toolProtocolError = true;
  if (toolProtocolError) reason = 'error';
  else if (sawTools && reason === 'complete') reason = 'tool_calls';
  // Client failure after a native terminal cannot erase already reported usage.
  // It still disqualifies the candidate, and never revives a cancelled task.
  const terminal = nativeTerminals === 1 && !invalid && !hasErrors && reason !== 'missing_terminal';
  hasErrors ||=
    toolProtocolError ||
    invalid ||
    recordedFailure ||
    reason === 'error' ||
    reason === 'missing_terminal';
  hasErrors ||= !responseShapeSupported;
  if (invalid || recordedFailure) reason = cancelled ? 'cancelled' : 'error';
  return {
    reason,
    terminal,
    nativeUsage: terminal ? nativeUsage : null,
    candidateText,
    ...(sawTools ? { hasToolCalls: true as const } : {}),
    ...(toolProtocolError && { toolProtocolError: true as const }),
    ...((contextWindowExceeded && reason === 'error') ||
    (terminal && reason === 'truncated' && anthropicStop === 'model_context_window_exceeded')
      ? { contextWindowExceeded: true as const }
      : {}),
    candidateJson:
      terminal && !hasErrors && reason === 'complete' ? jsonObjectText(candidateText) : null,
    hasErrors,
    responseShapeSupported,
  };
}

function jsonObjectText(text: string): string | null {
  if (!text.trimStart().startsWith('{')) return null;
  try {
    const value: unknown = JSON.parse(text);
    return object(value) ? canonicalJson(value) : null;
  } catch {
    return null;
  }
}

function terminalResponseText(output: unknown): string | undefined {
  if (!Array.isArray(output)) return;
  const texts: string[] = [];
  for (const value of output) {
    const item = object(value);
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const entry of item.content) {
      const part = object(entry);
      if (part?.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  return texts.length ? texts.join('') : undefined;
}
