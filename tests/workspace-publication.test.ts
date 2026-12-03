import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it } from 'vitest';
import {
  WorkspacePublicationManager,
  reapExitedThreadPublicationClaims,
  type PublicationInput,
} from '../packages/workspaces/src/publication.js';

const home = resolve('.cache/workspace-publication-tests');
const fixtures: Array<{ directory: string; manager: WorkspacePublicationManager }> = [];
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const loader = `
  const {registerHooks}=await import('node:module');
  const fs=await import('node:fs');
  registerHooks({resolve(specifier,context,next){
    if(specifier.startsWith('.')&&specifier.endsWith('.js')&&context.parentURL){
      const js=new URL(specifier,context.parentURL),ts=new URL(js.href.slice(0,-3)+'.ts');
      if(!fs.existsSync(js)&&fs.existsSync(ts))return next(ts.href,context);
    }
    return next(specifier,context);
  }});
`;
afterEach(() => {
  for (const { directory, manager } of fixtures.splice(0)) {
    for (const journal of manager.pending()) {
      if (journal.completion !== null) {
        manager.finish(journal.id, journal.completion);
        continue;
      }
      for (const file of journal.files) {
        const target = join(file.root, file.path);
        if (file.before === null) {
          if (existsSync(target)) rmSync(target);
        } else {
          mkdirSync(resolve(target, '..'), { recursive: true });
          writeFileSync(target, Buffer.from(file.before, 'base64'));
        }
      }
      manager.finish(journal.id, false);
    }
    const rel = relative(home, directory);
    if (!rel || rel.startsWith('..')) throw Error('UNSAFE_FIXTURE_CLEANUP');
    rmSync(directory, { recursive: true, force: true });
  }
});
function fixture() {
  mkdirSync(home, { recursive: true });
  const directory = mkdtempSync(join(home, 'case-')),
    dataDir = join(directory, 'data'),
    root = join(directory, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'old.txt'), 'old');
  writeFileSync(join(root, 'delete.txt'), 'delete');
  const manager = new WorkspacePublicationManager(dataDir);
  const input: PublicationInput = {
    taskId: 'task',
    commandId: 'command',
    ownerEpoch: 7,
    fromRevision: hash('from'),
    toRevision: hash('to'),
    files: [
      {
        root,
        path: 'old.txt',
        beforeHash: hash('old'),
        afterHash: hash('new'),
        afterBytes: Buffer.from('new'),
      },
      {
        root,
        path: 'nested/create.txt',
        beforeHash: null,
        afterHash: hash('created'),
        afterBytes: Buffer.from('created'),
      },
      { root, path: 'delete.txt', beforeHash: hash('delete'), afterHash: null, afterBytes: null },
    ],
  };
  fixtures.push({ directory, manager });
  return { directory, dataDir, root, manager, input };
}
function crash(
  f: ReturnType<typeof fixture>,
  phase: 'first-file' | 'after-files' | 'before-journal',
): void {
  const input = {
    ...f.input,
    files: f.input.files.map((x) => ({
      ...x,
      afterBytes: x.afterBytes?.toString('base64') ?? null,
    })),
  };
  const source = `${loader}
    const {syncBuiltinESMExports}=await import('node:module');
    const original=fs.default.renameSync;
    fs.default.renameSync=(from,to)=>{
      if(${JSON.stringify(phase)}==='before-journal'&&String(to).includes('workspace-publications')&&String(to).endsWith('.json'))process.kill(process.pid,"SIGKILL");
      original(from,to);
      if(${JSON.stringify(phase)}==='first-file'&&String(from).endsWith('-after.tmp'))process.kill(process.pid,"SIGKILL");
    };syncBuiltinESMExports();
    const {WorkspacePublicationManager}=await import(${JSON.stringify(pathToFileURL(resolve('packages/workspaces/src/publication.ts')).href)});
    const input=${JSON.stringify(input)};
    input.files=input.files.map(x=>({...x,afterBytes:x.afterBytes===null?null:Buffer.from(x.afterBytes,'base64')}));
    const manager=new WorkspacePublicationManager(${JSON.stringify(f.dataDir)});
    const id=manager.stage(input);manager.apply(id);process.kill(process.pid,"SIGKILL");
  `;
  const result = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', source],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(process.platform === 'win32' ? 1 : null);
  expect(result.signal).toBe(process.platform === 'win32' ? null : 'SIGKILL');
}
function expectOld(f: ReturnType<typeof fixture>) {
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('old');
  expect(readFileSync(join(f.root, 'delete.txt'), 'utf8')).toBe('delete');
  expect(existsSync(join(f.root, 'nested/create.txt'))).toBe(false);
}
function expectNew(f: ReturnType<typeof fixture>) {
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('new');
  expect(readFileSync(join(f.root, 'nested/create.txt'), 'utf8')).toBe('created');
  expect(existsSync(join(f.root, 'delete.txt'))).toBe(false);
}
it('stages before changing files and publishes create/replace/delete only on apply', () => {
  const f = fixture(),
    id = f.manager.stage(f.input);
  expectOld(f);
  const journal = f.manager.pending()[0]!;
  expect(journal).toMatchObject({
    id,
    taskId: 'task',
    commandId: 'command',
    ownerEpoch: 7,
    dataDir: f.dataDir,
  });
  f.manager.apply(id);
  expectNew(f);
  f.manager.finish(id, true);
  expect(f.manager.pending()).toEqual([]);
});
it('rolls back actual published bytes and retries the same identity without losing history', () => {
  const f = fixture(),
    id = f.manager.stage(f.input);
  f.manager.apply(id);
  f.manager.finish(id, false);
  expectOld(f);
  expect(existsSync(join(f.root, 'nested'))).toBe(false);
  const again = f.manager.stage(f.input);
  expect(again).toBe(id);
  f.manager.apply(again);
  f.manager.finish(again, true);
  expectNew(f);
});
it('does not adopt a pre-existing file in the publication staging namespace', () => {
  const f = fixture(),
    id = f.manager.stage(f.input);
  f.manager.finish(id, false);
  const target = join(f.root, 'old.txt') + '.horae-' + id + '-after.tmp';
  writeFileSync(target, 'user-owned bytes');
  expect(() => f.manager.stage(f.input)).toThrow('PUBLICATION_TEMP_CONFLICT');
  expect(readFileSync(target, 'utf8')).toBe('user-owned bytes');
  expect(f.manager.pending()).toEqual([]);
});
it('rolls back an actual earlier rename when the next filesystem write throws', () => {
  const f = fixture(),
    input = {
      ...f.input,
      files: f.input.files.map((x) => ({
        ...x,
        afterBytes: x.afterBytes?.toString('base64') ?? null,
      })),
    };
  const source = `${loader}
      const {syncBuiltinESMExports}=await import('node:module');const rename=fs.default.renameSync;let applied=0;
      fs.default.renameSync=(from,to)=>{if(String(from).endsWith('-after.tmp')&&++applied===2)throw Error('INJECTED_SECOND_RENAME');return rename(from,to)};
      syncBuiltinESMExports();
      const {WorkspacePublicationManager}=await import(${JSON.stringify(pathToFileURL(resolve('packages/workspaces/src/publication.ts')).href)});
      const input=${JSON.stringify(input)};input.files=input.files.map(x=>({...x,afterBytes:x.afterBytes===null?null:Buffer.from(x.afterBytes,'base64')}));
      const manager=new WorkspacePublicationManager(${JSON.stringify(f.dataDir)}),id=manager.stage(input);
      try{manager.apply(id);throw Error('EXPECTED_IO_FAILURE')}catch(error){if(error.message!=='INJECTED_SECOND_RENAME')throw error;manager.finish(id,false)};
    `;
  const result = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', source],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expectOld(f);
  expect(f.manager.pending()).toEqual([]);
});
it('preserves external edits and refuses the entire recovery before touching other files', () => {
  const f = fixture(),
    id = f.manager.stage(f.input);
  f.manager.apply(id);
  writeFileSync(join(f.root, 'old.txt'), 'human edit');
  expect(f.manager.recover(() => 'REJECTED')[0]).toMatchObject({
    id,
    status: 'BLOCKED',
    reason: 'PUBLICATION_EXTERNAL_DRIFT',
  });
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('human edit');
  expect(readFileSync(join(f.root, 'nested/create.txt'), 'utf8')).toBe('created');
  writeFileSync(join(f.root, 'old.txt'), 'new');
  f.manager.finish(id, false);
  expectOld(f);
});
for (const accepted of [true, false])
  it(`recovers a real exited process after its first file (${accepted ? 'commit' : 'rollback'})`, () => {
    const f = fixture();
    crash(f, 'first-file');
    expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('new');
    expect(existsSync(join(f.root, 'nested/create.txt'))).toBe(false);
    expect(f.manager.recover(() => (accepted ? 'ACCEPTED' : 'REJECTED'))[0]).toMatchObject({
      status: 'RECOVERED',
    });
    if (accepted) expectNew(f);
    else expectOld(f);
    expect(f.manager.recover(() => 'REJECTED')).toEqual([]);
  });
it('retains accepted bytes when the process exits after files but before journal cleanup', () => {
  const f = fixture();
  crash(f, 'after-files');
  expectNew(f);
  expect(f.manager.recover(() => 'ACCEPTED')[0]?.status).toBe('RECOVERED');
  expectNew(f);
});
it('a terminal cleanup crash never replays old bytes over a later publication from another dataDir', () => {
  const f = fixture(),
    input = {
      ...f.input,
      files: f.input.files.map((x) => ({
        ...x,
        afterBytes: x.afterBytes?.toString('base64') ?? null,
      })),
    };
  const source = `${loader}
      const {syncBuiltinESMExports}=await import('node:module');const unlink=fs.default.unlinkSync;let id=null;
      fs.default.unlinkSync=(file)=>{
        const owned=id&&String(file).includes('horae-workspace-publication-claims-v1')&&String(file).endsWith('.json')&&JSON.parse(fs.readFileSync(file,'utf8')).id===id;
        unlink(file);if(owned)process.kill(process.pid,'SIGKILL');
      };syncBuiltinESMExports();
      const {WorkspacePublicationManager}=await import(${JSON.stringify(pathToFileURL(resolve('packages/workspaces/src/publication.ts')).href)});
      const input=${JSON.stringify(input)};input.files=input.files.map(x=>({...x,afterBytes:x.afterBytes===null?null:Buffer.from(x.afterBytes,'base64')}));
      const manager=new WorkspacePublicationManager(${JSON.stringify(f.dataDir)});id=manager.stage(input);manager.apply(id);manager.finish(id,true);
    `;
  const result = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', source],
    { encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(process.platform === 'win32' ? 1 : null);
  const journal = f.manager.pending()[0]!;
  expect(journal.completion).toBe(true);
  expectNew(f);
  expect(() => f.manager.apply(journal.id)).toThrow('PUBLICATION_ALREADY_COMPLETED');
  expect(() => f.manager.finish(journal.id, false)).toThrow('PUBLICATION_DECISION_MISMATCH');
  const other = new WorkspacePublicationManager(join(f.directory, 'another-data'));
  const otherId = other.stage({
    ...f.input,
    commandId: 'later',
    files: [
      {
        ...f.input.files[0]!,
        beforeHash: hash('new'),
        afterHash: hash('later'),
        afterBytes: Buffer.from('later'),
      },
    ],
  });
  other.apply(otherId);
  other.finish(otherId, true);
  expect(f.manager.recover(() => 'ACCEPTED')[0]?.status).toBe('RECOVERED');
  expect(readFileSync(join(f.root, 'old.txt'), 'utf8')).toBe('later');
});
it('holds overlapping directories across dataDirs, while unrelated roots remain independent', () => {
  const f = fixture(),
    id = f.manager.stage(f.input),
    other = new WorkspacePublicationManager(join(f.directory, 'other-data'));
  expect(() => other.stage({ ...f.input, taskId: 'other' })).toThrow('PUBLICATION_ROOT_BUSY');
  const nestedInput = {
    ...f.input,
    files: [{ ...f.input.files[0]!, root: f.directory, path: 'project/old.txt' }],
  };
  expect(() => other.stage(nestedInput)).toThrow('PUBLICATION_ROOT_BUSY');
  const separate = join(f.directory, 'separate');
  mkdirSync(separate);
  writeFileSync(join(separate, 'old.txt'), 'old');
  const separateId = other.stage({
    ...f.input,
    files: [{ ...f.input.files[0]!, root: separate }],
  });
  other.finish(separateId, false);
  f.manager.finish(id, false);
});
it('retains a live foreign-process root fence and releases it only after rollback', async () => {
  const f = fixture(),
    input = {
      ...f.input,
      files: f.input.files.map((x) => ({
        ...x,
        afterBytes: x.afterBytes?.toString('base64') ?? null,
      })),
    };
  const source = `${loader}
      const {WorkspacePublicationManager}=await import(${JSON.stringify(pathToFileURL(resolve('packages/workspaces/src/publication.ts')).href)});
      const input=${JSON.stringify(input)};input.files=input.files.map(x=>({...x,afterBytes:x.afterBytes===null?null:Buffer.from(x.afterBytes,'base64')}));
      const manager=new WorkspacePublicationManager(${JSON.stringify(f.dataDir)}),id=manager.stage(input);
      process.stdout.write('READY');process.stdin.once('data',()=>{manager.finish(id,false);process.exit(0)});
    `;
  const child = spawn(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', source],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let errors = '';
  child.stderr.on('data', (bytes) => {
    errors += bytes;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code) => reject(Error('EARLY_EXIT:' + code + errors)));
    });
    const other = new WorkspacePublicationManager(join(f.directory, 'foreign'));
    expect(() => other.stage({ ...f.input, taskId: 'foreign-task' })).toThrow(
      'PUBLICATION_ROOT_BUSY',
    );
    child.stdin.write('finish');
    expect(await exited).toBe(0);
    expect(errors).toBe('');
    const id = other.stage({ ...f.input, taskId: 'foreign-task' });
    other.finish(id, false);
    expectOld(f);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
  }
});
it('a dead process with no published journal leaves no file effects or permanent directory fence', () => {
  const f = fixture();
  crash(f, 'before-journal');
  expectOld(f);
  expect(f.manager.pending()).toEqual([]);
  const id = f.manager.stage(f.input);
  f.manager.apply(id);
  f.manager.finish(id, true);
  expectNew(f);
});
it('leaves unconfirmed authority blocked instead of inferring a new publication', () => {
  const f = fixture(),
    id = f.manager.stage(f.input);
  expect(f.manager.recover(() => 'BLOCKED')).toEqual([
    { id, status: 'BLOCKED', decision: 'BLOCKED', reason: 'PUBLICATION_AUTHORITY_UNCONFIRMED' },
  ]);
  expectOld(f);
  f.manager.finish(id, false);
});
it('detects journal tampering before accepting its images and keeps the original recoverable', () => {
  const f = fixture(),
    id = f.manager.stage(f.input),
    file = join(f.dataDir, 'workspace-publications', id + '.json');
  const original = readFileSync(file);
  const json = JSON.parse(original.toString());
  json.taskId = 'different';
  writeFileSync(file, JSON.stringify(json));
  expect(() => f.manager.pending()).toThrow('PUBLICATION_CHECKSUM_MISMATCH');
  writeFileSync(file, original);
  f.manager.finish(id, false);
});
it('a copied intent cannot recover into the original external directory from a restored dataDir', () => {
  const f = fixture(),
    id = f.manager.stage(f.input),
    otherData = join(f.directory, 'restored'),
    other = new WorkspacePublicationManager(otherData);
  mkdirSync(join(otherData, 'workspace-publications'));
  copyFileSync(
    join(f.dataDir, 'workspace-publications', id + '.json'),
    join(otherData, 'workspace-publications', id + '.json'),
  );
  expect(() => other.pending()).toThrow('PUBLICATION_LOCATION_MISMATCH');
  expectOld(f);
  f.manager.finish(id, false);
});
it('rejects stale images, escaping paths and links without publishing an intent', () => {
  const f = fixture();
  expect(() =>
    f.manager.stage({ ...f.input, files: [{ ...f.input.files[0]!, afterHash: hash('wrong') }] }),
  ).toThrow('WORKSPACE_DISK_CONFLICT');
  expect(() =>
    f.manager.stage({ ...f.input, files: [{ ...f.input.files[0]!, path: '../outside' }] }),
  ).toThrow();
  const outside = join(f.directory, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'old.txt'), 'old');
  symlinkSync(outside, join(f.root, 'link'), 'junction');
  expect(() =>
    f.manager.stage({ ...f.input, files: [{ ...f.input.files[0]!, path: 'link/old.txt' }] }),
  ).toThrow('PUBLICATION_LINKED_PATH');
  expect(f.manager.pending()).toEqual([]);
  expectOld(f);
});
it('requires observed exact Worker exit before reclaiming its same-PID claim', async () => {
  const f = fixture();
  const input = {
    ...f.input,
    files: f.input.files.map((x) => ({
      ...x,
      afterBytes: x.afterBytes?.toString('base64') ?? null,
    })),
  };
  const source = `(async()=>{${loader}
      const {WorkspacePublicationManager}=await import(${JSON.stringify(pathToFileURL(resolve('packages/workspaces/src/publication.ts')).href)});
      const input=${JSON.stringify(input)};input.files=input.files.map(x=>({...x,afterBytes:x.afterBytes===null?null:Buffer.from(x.afterBytes,'base64')}));
      const manager=new WorkspacePublicationManager(${JSON.stringify(f.dataDir)});manager.apply(manager.stage(input));process.exit(0);
    })().catch(error=>{console.error(error);process.exit(1)});`;
  const worker = new Worker(source, {
      eval: true,
      execArgv: ['--no-warnings', '--experimental-transform-types'],
    }),
    id = worker.threadId;
  const exit = await new Promise<number>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', resolve);
  });
  expect(exit).toBe(0);
  expect(f.manager.recover(() => 'REJECTED')[0]).toMatchObject({
    status: 'BLOCKED',
    reason: 'PUBLICATION_ROOT_BUSY',
  });
  reapExitedThreadPublicationClaims(id);
  const other = new WorkspacePublicationManager(join(f.directory, 'foreign-data'));
  expect(() =>
    other.stage({
      ...f.input,
      files: [
        {
          ...f.input.files[0]!,
          beforeHash: hash('new'),
          afterHash: hash('other'),
          afterBytes: Buffer.from('other'),
        },
      ],
    }),
  ).toThrow('PUBLICATION_RECOVERY_REQUIRED');
  expect(f.manager.recover(() => 'REJECTED')[0]?.status).toBe('RECOVERED');
  expectOld(f);
});
