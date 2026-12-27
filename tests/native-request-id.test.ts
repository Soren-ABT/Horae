import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { rootRequestId, scopedRequestId } from '../packages/kernel/src/native-request-id.js';

it('keeps existing root and scoped receipt identities after separating planner dependencies', () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  expect(rootRequestId('op', 0)).toBe('tool-' + digest('op:0'));
  expect(rootRequestId('op', 2)).toBe('tool-' + digest('op:2'));
  expect(scopedRequestId('turn', 0)).toBe('cluster-tool-' + digest('{"turnId":"turn"}'));
  expect(scopedRequestId('turn', 1)).toBe(
    'cluster-tool-' + digest('{"callIndex":1,"turnId":"turn"}'),
  );
});

it.each(['file-checkpoint', 'edit-replay', 'context-source-schema', 'native-call-plan'])(
  'loads %s first in a fresh Node process without partially initialized schemas',
  (first) => {
    const dir = new URL('../dist/packages/kernel/src/', import.meta.url);
    const load = (module: string) => JSON.stringify(new URL(module + '.js', dir).href);
    const program = `
      await import(${load(first)});
      const {FileCheckpointSchema} = await import(${load('file-checkpoint')});
      const {rootRequestId} = await import(${load('native-call-plan')});
      FileCheckpointSchema.parse({targets:[{path:null,state:'unverified'}],exactContentRequired:false});
      process.stdout.write(rootRequestId('op',0));
    `;
    expect(
      execFileSync(process.execPath, ['--input-type=module', '-e', program], {
        encoding: 'utf8',
        timeout: 15000,
      }),
    ).toBe(rootRequestId('op', 0));
  },
  20000,
);
