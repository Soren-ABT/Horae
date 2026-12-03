// Offline source verification, portable evidence and atomic optional activation.
import { importEvaluationReport } from '../dist/packages/kernel/src/evaluation-import.js';
const arg = (name) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error('Required: ' + name);
  return process.argv[i + 1];
};
const result = await importEvaluationReport(
  arg('--source-dir'),
  arg('--target-dir'),
  arg('--report-hash'),
  process.argv.includes('--activate'),
);
console.log(JSON.stringify(result, null, 2));
