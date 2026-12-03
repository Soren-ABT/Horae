import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [dataDir, stamp, backupDir, point] = process.argv.slice(2);
const rename = fs.renameSync,
  unlink = fs.unlinkSync;
let crashed = false;
const hit = (path) => String(path).includes('artifact-gc-quarantine');
fs.renameSync = (...args) => {
  const result = rename(...args);
  if (!crashed && point === 'quarantine' && hit(args[1])) {
    crashed = true;
    process.exit(79);
  }
  return result;
};
fs.unlinkSync = (...args) => {
  const result = unlink(...args);
  if (!crashed && point === 'complete' && String(args[0]).endsWith('artifact-gc-journal.json')) {
    crashed = true;
    process.exit(79);
  }
  if (!crashed && point === 'purge' && hit(args[0])) {
    crashed = true;
    process.exit(79);
  }
  return result;
};
syncBuiltinESMExports();
const { collectArtifacts } = await import('../../dist/packages/kernel/src/artifact-collection.js');
await collectArtifacts({ dataDir, expectedStamp: stamp, backupDir });
throw Error('CRASH_POINT_NOT_REACHED');
