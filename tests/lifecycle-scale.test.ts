import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

it('checks actual clean/probed KernelClient reads, exact totals, payload bounds and queue/memory diagnostics on two reproducible growth axes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-lifecycle-scale-result-')),
    output = join(directory, 'result.json');
  try {
    const child = spawn(
      process.execPath,
      [
        'tools/lifecycle-scale.mjs',
        '--axes',
        'archive-growth,local-history',
        '--sizes',
        '8,16',
        '--samples',
        '2',
        '--probe-samples',
        '1',
        '--warmups',
        '0',
        '--burst',
        '3',
        '--smoke',
        '--output',
        output,
      ],
      { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let log = '';
    child.stdout.on('data', (value) => {
      log += String(value);
    });
    child.stderr.on('data', (value) => {
      log += String(value);
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    expect(code, log).toBe(0);
    const result = JSON.parse(readFileSync(output, 'utf8'));
    expect(result).toMatchObject({
      status: 'passed',
      purpose: 'instrumentation smoke; timings are not a performance baseline',
    });
    expect(result.scenarios).toHaveLength(4);
    expect(new Set(result.scenarios.map((row: any) => row.seed.seedDigest)).size).toBe(4);
    for (const scenario of result.scenarios) {
      expect(scenario.clean.mode).toBe('unmodified-rpc');
      expect(scenario.structure.mode).toBe('instrumented-structure');
      expect(scenario.clean.cases).toHaveLength(6);
      for (const plain of scenario.clean.cases) {
        const probe = scenario.structure.cases.find((row: any) => row.name === plain.name);
        expect(plain.samplesMs).toHaveLength(2);
        expect(probe.work.samples).toHaveLength(1);
        expect(probe.replyDigest, `${scenario.seed.axis}:${scenario.seed.size}:${plain.name}`).toBe(
          plain.replyDigest,
        );
        expect(probe.work.samples[0]).toMatchObject({
          jsonParses: expect.any(Number),
          nativeRows: expect.any(Number),
          jsonInputBytes: expect.any(Number),
          sendToHandlerMs: expect.any(Number),
          promiseQueueMs: expect.any(Number),
        });
        expect(
          plain.bytes.every(
            (row: any) => row.jsonUtf8ResponseBytes > 0 && row.v8SerializedResponseBytes > 0,
          ),
        ).toBe(true);
      }
      expect(scenario.structure.after.after.heapUsed).toBeGreaterThan(0);
      expect(scenario.structure.after.after.rss).toBeGreaterThan(0);
      const message = scenario.structure.cases.find((row: any) => row.name === 'userTaskLatest');
      expect(message.returnedRows).toBe(Math.min(20, scenario.seed.activeMessages));
      expect(
        message.work.samples[0].queries.some((row: any) => row.sql.includes('COUNT(*) AS total')),
      ).toBe(true);
      expect(scenario.structure.after.plans.some((row: any) => row.plan?.length > 0)).toBe(true);
      expect(scenario.structure.burst).toHaveLength(3);
      expect(scenario.structure.burst.every((row: any) => row.metrics.sendToHandlerMs >= 0)).toBe(
        true,
      );
    }
  } finally {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-lifecycle-scale-result-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60000);
