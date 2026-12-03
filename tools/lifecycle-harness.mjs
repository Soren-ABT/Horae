import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareHarness } from './lifecycle-harness-plan.mjs';
import { executeHarness } from './lifecycle-harness-run.mjs';
import { readJson, safeCode } from './lifecycle-harness-common.mjs';

export async function main(args = process.argv.slice(2)) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (
      ![
        '--source-data-dir',
        '--model-id',
        '--output',
        '--execute',
        '--authorize',
        '--carry',
        '--profile',
      ].includes(args[i]) ||
      !args[i + 1] ||
      flags.has(args[i])
    )
      throw Error('HARNESS_ARGUMENTS');
    flags.set(args[i], args[i + 1]);
  }
  if (flags.has('--execute')) {
    if (flags.size !== 2 || !flags.has('--authorize')) throw Error('HARNESS_ARGUMENTS');
    return executeHarness(readJson(resolve(flags.get('--execute'))), flags.get('--authorize'));
  }
  if (
    flags.size !== 3 + Number(flags.has('--carry')) + Number(flags.has('--profile')) ||
    !['--source-data-dir', '--model-id', '--output'].every((f) => flags.has(f))
  )
    throw Error('HARNESS_ARGUMENTS');
  const plan = await prepareHarness({
    sourceDataDir: flags.get('--source-data-dir'),
    modelId: flags.get('--model-id'),
    output: flags.get('--output'),
    carry: flags.get('--carry'),
    profile: flags.get('--profile'),
  });
  return {
    prepared: true,
    providerCalls: 0,
    trials: plan.tasks.length,
    planHash: plan.planHash,
    planFile: join(plan.output, 'preregistration.json'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    console.error(JSON.stringify({ code: safeCode(error) }));
    process.exitCode = 1;
  }
}
