import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  prepareTaskSuite,
  runTaskSuite,
  normalizeTaskCards,
} from '../dist/packages/control/src/evaluation-task-suite.js';
import { runEvaluationProtocol } from '../dist/packages/kernel/src/evaluation-protocol.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
if (process.argv.includes('--prepare-only') && process.argv.includes('--run'))
  throw Error('Choose --prepare-only or --run');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  if (i < 0) {
    if (fallback !== undefined) return fallback;
    throw Error('Required: ' + name);
  }
  return process.argv[i + 1];
};
const dataDir = resolve(arg('--data-dir')),
  root = resolve('research/evaluation-safety-implementation-guide-20261106/tasks');
const cards = normalizeTaskCards(
  process.argv.includes('--cards')
    ? JSON.parse(readFileSync(arg('--cards'), 'utf8'))
    : [
        ...JSON.parse(readFileSync(root + '/development.json', 'utf8')),
        ...JSON.parse(readFileSync(root + '/heldout.json', 'utf8')),
      ],
);
const protocol = await runEvaluationProtocol(dataDir, {
  cwd: resolve('.'),
  checks: [
    {
      name: 'suite-preflight',
      command: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        'import("./dist/packages/contracts/src/evaluation-tasks.js").then(x=>{if(!x.EvaluationTaskCardSchema)process.exit(1)})',
      ],
    },
  ],
});
const suite = prepareTaskSuite(dataDir, cards, {
  id: arg('--id', 'es-task-suite'),
  protocolHash: protocol.hash,
  mode: process.argv.includes('--five-baselines') ? 'FIVE_BASELINES' : 'DUAL',
  maxCalls: Number(arg('--max-calls', '10000')),
  deadline: Date.now() + Number(arg('--elapsed-ms', '3600000')),
});
writeFileSync(
  resolve(dataDir, 'prepared-suite.json'),
  JSON.stringify(
    { experimentId: suite.experimentId, packHash: suite.packHash, tasks: suite.tasks },
    null,
    2,
  ) + '\n',
);
if (process.argv.includes('--run')) {
  const module = await import(
    new URL('file:///' + resolve(arg('--execution-module')).replaceAll('\\', '/')).href
  );
  const client = await KernelClient.open(dataDir);
  try {
    console.log(
      JSON.stringify(
        await runTaskSuite(client, dataDir, suite, await module.executionOptions()),
        null,
        2,
      ),
    );
  } finally {
    await client.close();
  }
} else
  console.log(
    JSON.stringify(
      {
        prepared: true,
        providerCalls: 0,
        packHash: suite.packHash,
        tasks: suite.tasks.length,
        modes: [...new Set(suite.tasks.map((t) => t.architecture))],
      },
      null,
      2,
    ),
  );
