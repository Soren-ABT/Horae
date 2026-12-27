import { describe, expect, it } from 'vitest';
import {
  COMPACTION_LIMITS,
  deterministicCompactionProvider as provider,
  type CompactionInput,
} from '../packages/kernel/src/compaction.js';

function crowded(): CompactionInput {
  return {
    sessionId: 'session-密集',
    trigger: 'PRESSURE',
    from: 50,
    to: 62,
    turns: Array.from({ length: 12 }, (_, i) => ({
      seq: i + 50,
      turnId: 'turn-' + i,
      operationId: 'op-' + i,
      prompt: '📖'.repeat(119) + '字🧪' + '汉字'.repeat(120),
      observations: Array.from({ length: 8 }, (_, j) => ({
        callId: 'call-' + j,
        name: 'read_' + (i + 50) + '_' + j,
        failed: j === 1,
        artifactHash: (8 * i + j).toString(16).padStart(64, '0'),
        content: j === 0 ? 'secret'.repeat(6000) : 'private',
      })),
    })),
    todo: { summary: '验证提交', nextSteps: ['先读最新回执'], unresolved: ['保留未决项'] },
  };
}

describe('compaction under sustained tool pressure', () => {
  it('retains a complete recent suffix and reports exactly the turns missing from the summary', () => {
    const input = crowded();
    const result = provider.summarize(input);
    const kept = [...result.text.matchAll(/^- turn (\d+):/gm)].map((m) => Number(m[1]));
    expect(kept.at(-1)).toBe(61);
    expect(result.omitted).toBeGreaterThan(0);
    expect(kept).toEqual(input.turns.slice(result.omitted).map((t) => t.seq));
    expect(result.pruned).toBe(kept.length);
    expect(result.text).toContain('Earlier ' + result.omitted + ' retired turn');
    for (const turn of input.turns) {
      for (const obs of turn.observations) {
        expect(result.text.includes(obs.name)).toBe(kept.includes(turn.seq));
        expect(result.text.includes(obs.artifactHash!)).toBe(kept.includes(turn.seq));
      }
    }
    expect(result.text).toContain('先读最新回执');
    expect(result.text).toContain('保留未决项');
    expect(result.text).not.toMatch(/private|secret/);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(COMPACTION_LIMITS.summaryBytes);
    expect(Buffer.from(result.text).toString()).toBe(result.text);
    expect(provider.summarize(input)).toEqual(result);
  });

  it('keeps both next and unresolved items when the todo alone exceeds the budget', () => {
    const input = crowded();
    const long = '验证🧪'.repeat(300);
    input.todo = {
      summary: '目标' + long,
      nextSteps: Array(32).fill('下一步' + long),
      unresolved: Array(32).fill('未解决' + long),
    };
    const result = provider.summarize(input);
    expect(result.text).toContain('目标');
    expect(result.text).toContain('下一步');
    expect(result.text).toContain('未解决');
    expect(result.text).toContain('- turn 61:');
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(COMPACTION_LIMITS.summaryBytes);
    expect(result.text).not.toContain('\uFFFD');
  });

  it('handles tiny byte ceilings, including cuts inside multibyte characters', () => {
    const input = crowded();
    for (const summaryBytes of [0, 1, 40, 41, 42, 113, 114, 261, 301, 511, 733, 1024]) {
      const { text, omitted } = provider.summarize(input, { summaryBytes });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(summaryBytes);
      expect(text).not.toContain('\uFFFD');
      expect(Buffer.from(text).toString()).toBe(text);
      expect(omitted).toBe(input.turns.length);
      expect(text).not.toContain('read_');
    }
    expect(provider.summarize(input, { summarizedTurns: 0 }).omitted).toBe(input.turns.length);
  });
});
