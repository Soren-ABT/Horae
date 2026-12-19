import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { comparePairs } from '../scripts/bench-collaboration.mjs';

const run = (args: string[]) =>
  promisify(execFile)(process.execPath, [resolve('scripts/bench-collaboration.mjs'), ...args], {
    windowsHide: true,
    timeout: 150_000,
    env: {
      ...process.env,
      HORAE_COLLABORATION_BENCH_KEY: '',
      OPENAI_API_KEY: 'UNUSED_TEST_SENTINEL',
    },
  });

describe('equal-budget collaboration benchmark', () => {
  it('keeps ungraded attempts in the denominator and suppresses a partial comparison', () => {
    const row = {
      card: 'trial',
      split: 'DEVELOPMENT',
      policy: 'CURRENT',
      mode: 'SINGLE',
      status: 'FAIL',
      accounting: 'COMPLETE',
      modelCalls: 1,
    };
    const ultra = { ...row, mode: 'ULTRA', status: 'PASS' };
    expect(comparePairs([row, ultra])).toMatchObject({ ultraWins: 1, ultraMinusSingle: 1 });
    expect(comparePairs([row, { ...ultra, accounting: 'PENDING' }])).toMatchObject({
      unresolved: 1,
      ultraMinusSingle: null,
      ULTRA: { planned: 1, passed: 0 },
    });
    expect(() => comparePairs([row])).toThrow('both architectures');
    expect(() => comparePairs([row, { ...ultra, policy: 'OTHER' }])).toThrow('one policy');
  });

  it('requires explicit live mode, the full ceiling, and a dedicated credential', async () => {
    await expect(run(['--model', 'sample'])).rejects.toThrow('explicit --live');
    const live = ['--live', '--model', 'sample'];
    await expect(run(live)).rejects.toThrow('--max-total-calls 192');
    await expect(run([...live, '--max-total-calls', '192'])).rejects.toThrow(
      'HORAE_COLLABORATION_BENCH_KEY',
    );
  }, 45_000);

  it('grades real single and team deliveries through isolated offline SDK requests', async () => {
    const { stdout } = await run([]);
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({
      evidence: 'SCRIPTED_OFFLINE_ONLY',
      planned: 16,
      maxCalls: 192,
      externalRequests: 0,
      protocolVerified: true,
      budgetPerArm: { calls: 12, maxOutputTokens: 2048 },
    });
    expect(stdout).not.toContain('UNUSED_TEST_SENTINEL');
    expect(report.rows).toHaveLength(report.planned);
    expect(Object.keys(report.comparisons)).toEqual(['CURRENT', 'CONDITIONAL_RULES']);
    let calls = 0;
    for (const row of report.rows) {
      expect(row.status).toBe('PASS');
      expect(row.accounting).toBe('COMPLETE');
      expect(row.terminalReason).toBe('DELIVERED');
      expect(row.modelCalls).toBeLessThanOrEqual(report.budgetPerArm.calls);
      expect(row.tools).toBeGreaterThan(0);
      expect(row.nativeTokens).toBeNull();
      if (row.mode === 'ULTRA') {
        expect(row.workerCalls).toBeGreaterThan(0);
        expect(row.models).toEqual(expect.arrayContaining(['offline-main', 'offline-worker']));
      } else expect(row.workerCalls).toBe(0);
      calls += row.modelCalls;
    }
    expect(report.sdkRequests).toBe(calls);
    for (const comparison of Object.values(report.comparisons)) {
      expect(comparison).toMatchObject({
        SINGLE: { planned: 4, passed: 4, delegated: 0 },
        ULTRA: { planned: 4, passed: 4, delegated: 4 },
        unresolved: 0,
        ties: 4,
      });
    }
  }, 165_000);
});
