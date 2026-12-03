import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ArtifactStore, Store, restoreBackup, verifyBackup } from '../dist/packages/storage/src/index.js';
import { planArtifactRetention } from '../dist/packages/kernel/src/artifact-retention.js';

const args = process.argv.slice(2);
let backup, output;
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--backup' && args[index+1]) backup = args[++index];
  else if (args[index] === '--output' && args[index+1]) output = args[++index];
  else throw new Error('Usage: node tools/artifact-retention.mjs --backup <completed-offline-backup> [--output <new-report.json>]');
}
if (!backup) throw new Error('A completed offline backup is required; the live data directory is never opened.');
const source = verifyBackup(resolve(backup));
const scratch = mkdtempSync(join(tmpdir(),'horae-retention-report-'));
let store;
try {
  const restored = restoreBackup(source.directory,join(scratch,'analysis-copy'));
  store = new Store(restored.directory);
  const plan = planArtifactRetention(store,new ArtifactStore(restored.directory));
  const report = {
    sourceBackup:{ directory:source.directory,databaseHash:source.databaseHash,schemaVersion:source.schemaVersion },
    analysis:'Temporary restored copy; source backup untouched, no deletion authorized; analysis copy removed after reporting.',
    plan,
  };
  const json = JSON.stringify(report,null,2)+'\n';
  if (output) writeFileSync(resolve(output),json,{ flag:'wx' });
  else process.stdout.write(json);
} finally {
  store?.close();
  if (dirname(scratch) === resolve(tmpdir()) && basename(scratch).startsWith('horae-retention-report-'))
    rmSync(scratch,{ recursive:true,force:true,maxRetries:5,retryDelay:50 });
}
