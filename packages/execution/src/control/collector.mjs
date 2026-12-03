import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mode = process.argv[2];
function writers() {
  return fs
    .readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .filter((name) => {
      try {
        const status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
        return /^Uid:\s+1000\s/m.test(status) && !/^State:\s+Z/m.test(status);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
        throw error;
      }
    })
    .map(Number);
}
if (process.getuid() !== 1000) throw new Error('CONTROL_UID');
if (mode === 'quiesce') {
  for (let round = 0; round < 100; round++) {
    const pids = writers();
    if (!pids.length) process.exit(0);
    for (const signal of ['SIGSTOP', 'SIGKILL'])
      for (const pid of pids) {
        try {
          process.kill(pid, signal);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    await wait(20);
  }
  throw new Error('WRITERS_NOT_QUIESCENT');
}
if (mode !== 'collect' || writers().length) throw new Error('OUTPUT_NOT_QUIESCENT');
const roots = JSON.parse(process.argv[3]);
if (
  !Array.isArray(roots) ||
  roots.some(
    (p) =>
      typeof p !== 'string' ||
      p.startsWith('/') ||
      p.split('/').some((v) => !v || v === '.' || v === '..'),
  )
)
  throw new Error('EXPORT_PATH');
const outputLimit = Number(process.argv[4]);
if (!Number.isInteger(outputLimit) || outputLimit < 1024 || outputLimit > 1048576)
  throw new Error('OUTPUT_LIMIT');
let total = 0,
  count = 0,
  logBudget = outputLimit;
function bytes(file, max) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('OUTPUT_NOT_REGULAR');
    if (stat.size > max) throw new Error('OUTPUT_LIMIT');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function emit(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}
for (const stream of ['stdout', 'stderr']) {
  const file = `/tmp/horae.${stream}`;
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let content, truncated;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('LOG_NOT_REGULAR');
    content = Buffer.alloc(Math.min(logBudget, stat.size));
    const n = fs.readSync(fd, content, 0, content.length, 0);
    if (n !== content.length) throw new Error('LOG_CHANGED');
    truncated = stat.size > content.length;
    logBudget -= content.length;
  } finally {
    fs.closeSync(fd);
  }
  emit({
    kind: 'log',
    stream,
    size: content.length,
    hash: sha(content),
    data: content.toString('base64'),
    truncated,
  });
}
const seen = new Set();
function walk(relative, depth = 0) {
  if (depth > 32 || seen.has(relative)) {
    if (depth > 32) throw new Error('OUTPUT_DEPTH');
    return;
  }
  seen.add(relative);
  if (++count > 20000) throw new Error('OUTPUT_COUNT');
  const file = path.posix.join('/work', relative),
    stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file).sort())
      walk(relative ? `${relative}/${name}` : name, depth + 1);
    return;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('OUTPUT_NOT_REGULAR');
  const content = bytes(file, 8 * 1048576);
  total += content.length;
  if (total > 32 * 1048576) throw new Error('OUTPUT_TOTAL_LIMIT');
  emit({
    kind: 'file',
    path: relative,
    size: content.length,
    hash: sha(content),
    data: content.toString('base64'),
  });
}
for (const relative of roots.length ? roots : ['']) {
  const segments = relative.split('/');
  for (let i = 1; i < segments.length; i++)
    if (!fs.lstatSync('/work/' + segments.slice(0, i).join('/')).isDirectory())
      throw new Error('EXPORT_PARENT');
  walk(relative);
}
emit({ kind: 'end', totalBytes: total });
