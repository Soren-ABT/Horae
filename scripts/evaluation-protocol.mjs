import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runEvaluationProtocol } from '../dist/packages/kernel/src/evaluation-protocol.js';
const arg = (name) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw Error('Required: ' + name);
  return process.argv[i + 1];
};
const checks = JSON.parse(readFileSync(arg('--checks-file'), 'utf8'));
const result = await runEvaluationProtocol(resolve(arg('--data-dir')), {
  cwd: resolve(arg('--cwd')),
  checks,
});
console.log(JSON.stringify(result, null, 2));
