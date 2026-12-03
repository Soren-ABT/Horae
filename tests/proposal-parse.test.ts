import { describe, expect, it } from 'vitest';
import {
  PARSE_LIMITS,
  parseEnvelope,
  type ParseLevel,
} from '../packages/kernel/src/proposal-parse.js';

/**
 * The ladder exists so a formatting slip costs nothing. Every case below is a
 * shape that used to end the turn as "no valid proposal".
 */

interface Envelope {
  kind: string;
  message: string;
}

const validate = (value: unknown): { success: true; data: Envelope } | { success: false } => {
  if (typeof value !== 'object' || value === null) return { success: false };
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== 'string' || typeof record.message !== 'string')
    return { success: false };
  return { success: true, data: { kind: record.kind, message: record.message } };
};

const BODY = JSON.stringify({ kind: 'progress', message: 'Reading the working copy.' });

describe('proposal parse ladder', () => {
  it('accepts a strict envelope at the first rung', () => {
    const result = parseEnvelope(BODY, validate);
    expect(result).toMatchObject({ ok: true, level: 'strict', value: { kind: 'progress' } });
  });

  it('unwraps a markdown fence', () => {
    const result = parseEnvelope('```json\n' + BODY + '\n```', validate);
    expect(result).toMatchObject({ ok: true, level: 'fenced' });
    expect(result.value?.message).toBe('Reading the working copy.');
  });

  it('finds the object inside surrounding prose', () => {
    const raw = `Sure — here is the proposal:\n${BODY}\nLet me know if you want a different order.`;
    expect(parseEnvelope(raw, validate)).toMatchObject({ ok: true, level: 'embedded' });
  });

  it('skips an earlier brace that is not an object', () => {
    const raw = `Note {not json} then ${BODY}`;
    expect(parseEnvelope(raw, validate)).toMatchObject({ ok: true, level: 'embedded' });
  });

  it('recovers a response cut in the middle when the ends still parse', () => {
    // A long prefix plus the body inside the retained head is the shape the
    // reference implementations recover; the middle is what gets dropped.
    const head = `Analysis line.\n`.repeat(600);
    const raw = head + BODY;
    const result = parseEnvelope(raw, validate);
    expect(result.ok).toBe(true);
    expect(['strict', 'embedded', 'truncated']).toContain(result.level);
  });

  it('reports failed for prose with no object at all', () => {
    const result = parseEnvelope('I could not complete this without more information.', validate);
    expect(result.ok).toBe(false);
    expect(result.level).toBe('failed');
    expect(result.excerpt).toContain('I could not complete');
  });

  it('reports failed for a well-formed object that fails the schema', () => {
    const result = parseEnvelope(JSON.stringify({ kind: 1 }), validate);
    expect(result.ok).toBe(false);
    expect(result.level).toBe('failed');
  });

  it('refuses empty input and an oversized body instead of scanning them', () => {
    expect(parseEnvelope('   \n ', validate)).toMatchObject({
      ok: false,
      level: 'failed',
      error: 'empty response',
    });
    const huge = 'x'.repeat(PARSE_LIMITS.inputBytes + 1);
    expect(parseEnvelope(huge, validate)).toMatchObject({
      ok: false,
      level: 'failed',
      error: 'response too large',
    });
  });

  it('never throws, whatever the input looks like', () => {
    const shapes = [
      '{"kind":"a","message":', // unclosed
      '{"kind":"a",,}',
      "{'kind':'a'}",
      '{{{',
      '\uFEFF' + BODY,
      '```\n```',
      '[]',
      'null',
      '"a string"',
    ];
    for (const raw of shapes) {
      const result = parseEnvelope(raw, validate);
      expect(typeof result.ok).toBe('boolean');
      expect(['strict', 'fenced', 'embedded', 'truncated', 'failed'] as ParseLevel[]).toContain(
        result.level,
      );
    }
  });

  it('does not fabricate a proposal by repairing brackets', () => {
    // A guessed value is worse than a degraded answer, so an unclosed object must
    // never be accepted on a best-effort basis.
    expect(parseEnvelope('{"kind":"progress","message":"half', validate).ok).toBe(false);
    expect(parseEnvelope('{"kind":"progress" "message":"x"}', validate).ok).toBe(false);
  });

  it('bounds the number of candidate starts it tries', () => {
    const manyBraces = '{'.repeat(PARSE_LIMITS.embeddedCandidates * 4);
    const result = parseEnvelope(manyBraces, validate);
    expect(result.ok).toBe(false);
  });
});
