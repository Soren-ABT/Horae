/**
 * Parse ladder for a proposal envelope.
 *
 * The plan's preferred fix is to stop asking the model for a JSON envelope at all
 * (native tool calls). Until every connection supports that, a non-empty share of
 * turns arrives as JSON wrapped in prose or a markdown fence, and the previous
 * implementation treated all of it as "no proposal" — which cost a whole turn for
 * a formatting nicety.
 *
 * This module is deliberately small and pure: it never throws, never looks at the
 * filesystem, and reports which rung succeeded so format health can be measured
 * instead of guessed.
 *
 * It does **not** repair brackets or quotes. Guessing at structure is how a
 * malformed envelope gets accepted as a valid one, and a wrong proposal is worse
 * than a degraded answer. The only structural repair here is dropping an
 * unparseable middle, which is what the reference implementations do.
 */

export type ParseLevel = 'strict' | 'fenced' | 'embedded' | 'truncated' | 'failed';

export interface ParseOutcome<T> {
  ok: boolean;
  value?: T;
  level: ParseLevel;
  /** Human-readable reason for the last failure, for the diagnostic event. */
  error?: string;
  /** First characters of the input, so a log can identify the shape without the body. */
  excerpt?: string;
}

/** Envelope budgets: a proposal is small, and an unbounded scan is a denial of service. */
export const PARSE_LIMITS = Object.freeze({
  inputBytes: 262_144,
  excerptChars: 200,
  /** Rungs 3 and 4 walk the string; cap the candidate starts we try. */
  embeddedCandidates: 64,
});

type Validator<T> = (value: unknown) => { success: true; data: T } | { success: false };

function excerptOf(raw: string): string {
  return raw.slice(0, PARSE_LIMITS.excerptChars);
}

function attempt<T>(text: string, validate: Validator<T>): { value?: T; error?: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'JSON parse failed' };
  }
  const checked = validate(decoded);
  return checked.success ? { value: checked.data } : { error: 'schema mismatch' };
}

/** Strip a ```json … ``` (or bare ```) fence, keeping the body verbatim. */
function unfence(raw: string): string | null {
  const match = /```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n?\s*```/.exec(raw);
  return match?.[1] ?? null;
}

/**
 * Try each `{` as a start position and return the first decodable object.
 *
 * `JSON.parse` fails on trailing prose, so a proposal followed by "Let me know"
 * is invisible to a plain parse. This is the reference `raw_decode` behaviour.
 */
function embedded(raw: string, validate: Validator<unknown>): { value?: unknown; error?: string } {
  let tried = 0;
  for (let start = raw.indexOf('{'); start >= 0; start = raw.indexOf('{', start + 1)) {
    if (tried >= PARSE_LIMITS.embeddedCandidates) break;
    tried += 1;
    // `JSON.parse` reports the first syntax error position; use it to skip ahead
    // in O(1) instead of re-slicing from every character.
    let end = raw.lastIndexOf('}');
    while (end > start) {
      const candidate = raw.slice(start, end + 1);
      const result = attempt(candidate, validate);
      if (result.value !== undefined) return { value: result.value };
      const error = result.error ?? '';
      const position = /position (\d+)/.exec(error);
      if (!position) break;
      // Shrink to just before the reported failure and close the object again.
      const cut = start + Number(position[1]) - 1;
      if (cut <= start) break;
      end = raw.lastIndexOf('}', cut);
    }
  }
  return { error: 'no decodable object' };
}

/** Keep the head and tail, drop the middle: recovers a response cut in transit. */
function truncated(raw: string): string {
  const limit = 8_192;
  if (raw.length <= limit) return raw;
  const head = raw.slice(0, Math.floor(limit * 0.75));
  const tail = raw.slice(raw.length - Math.floor(limit * 0.25));
  return `${head}\n[middle omitted]\n${tail}`;
}

/**
 * Parse a proposal envelope, reporting which rung worked.
 *
 * `validate` must be a pure schema check; it is called up to
 * `PARSE_LIMITS.embeddedCandidates` times per rung, so it must be cheap.
 */
export function parseEnvelope<T>(raw: string, validate: Validator<T>): ParseOutcome<T> {
  const excerpt = excerptOf(raw);
  if (raw.trim() === '') return { ok: false, level: 'failed', error: 'empty response', excerpt };
  if (Buffer.byteLength(raw, 'utf8') > PARSE_LIMITS.inputBytes)
    return { ok: false, level: 'failed', error: 'response too large', excerpt };

  const strict = attempt(raw, validate);
  if (strict.value !== undefined)
    return { ok: true, value: strict.value, level: 'strict', excerpt };

  const fenced = unfence(raw);
  if (fenced !== null) {
    const fromFence = attempt(fenced, validate);
    if (fromFence.value !== undefined)
      return { ok: true, value: fromFence.value, level: 'fenced', excerpt };
  }

  const fromProse = embedded(raw, validate);
  if (fromProse.value !== undefined)
    return { ok: true, value: fromProse.value as T, level: 'embedded', excerpt };

  const shortened = truncated(raw);
  if (shortened !== raw) {
    const fromShortened = attempt(shortened, validate);
    if (fromShortened.value !== undefined)
      return { ok: true, value: fromShortened.value, level: 'truncated', excerpt };
  }

  return {
    ok: false,
    level: 'failed',
    error: strict.error ?? 'unparseable envelope',
    excerpt,
  };
}
