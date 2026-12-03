import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import { projectPathExclusion } from './index.js';
import { filesystemPathKey, type GitProject } from './git.js';

export type GitReviewTarget =
  { type: 'uncommitted' } | { type: 'base'; ref: string } | { type: 'commit'; ref: string };

export interface GitReviewChange {
  path: string;
  patch: string;
  left: Set<number>;
  right: Set<number>;
}

const patchOptions = [
  '--raw',
  '-z',
  '--patch',
  '--no-color',
  '--no-renames',
  '--no-textconv',
  '--no-ext-diff',
  '--ignore-submodules=dirty',
  '--no-relative',
];

function lines(path: string, patch: string): GitReviewChange {
  const left = new Set<number>();
  const right = new Set<number>();
  let oldLine = 0;
  let newLine = 0;
  let hunk = false;
  for (const line of patch.split('\n')) {
    const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (start) {
      oldLine = Number(start[1]);
      newLine = Number(start[2]);
      hunk = true;
    } else if (hunk) {
      if (line.startsWith('-')) left.add(oldLine++);
      else if (line.startsWith('+')) right.add(newLine++);
      else if (line.startsWith(' ')) {
        oldLine++;
        newLine++;
      }
    }
  }
  return { path, patch, left, right };
}

/** Partition a file patch before its first model call, preserving every original changed line. */
export function splitGitReviewChange(change: GitReviewChange, limit: number): GitReviewChange[] {
  if (change.patch.length <= limit) return [change];
  const [header, ...hunks] = change.patch.split(/(?=^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m);
  const available = limit - header!.length;
  const tooLarge = () =>
    new HoraeError(
      'REVIEW_PATCH_TOO_LARGE',
      `A line in the patch for ${change.path} exceeds the review limit.`,
    );
  if (!hunks.length || available <= 0) throw tooLarge();
  return hunks.flatMap((hunk) =>
    splitHunk(hunk, available, tooLarge)
      .map((part) => lines(change.path, header! + part))
      .filter((part) => part.left.size || part.right.size),
  );
}

function splitHunk(hunk: string, limit: number, tooLarge: () => Error): string[] {
  if (hunk.length <= limit) return [hunk];
  const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@([^\n]*)\n/.exec(hunk);
  if (!header) throw new HoraeError('INVALID_GIT_DIFF', 'Git returned a malformed hunk.');
  const context = header[3]!;
  const maximumBody = limit - 80 - context.length;
  const rows = hunk
    .slice(header[0].length)
    .split(/(?<=\n)/)
    .filter(Boolean);
  const parts: string[] = [];
  let oldStart = Number(header[1]);
  let newStart = Number(header[2]);
  let oldCount = 0;
  let newCount = 0;
  let body = '';
  const flush = () => {
    if (!body) return;
    parts.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${context}\n${body}`);
    oldStart += oldCount;
    newStart += newCount;
    oldCount = 0;
    newCount = 0;
    body = '';
  };
  for (let i = 0; i < rows.length; i++) {
    let row = rows[i]!;
    const marker = row[0];
    if (rows[i + 1]?.startsWith('\\')) row += rows[++i]!;
    if (row.length > maximumBody) throw tooLarge();
    if (body.length + row.length > maximumBody) flush();
    body += row;
    if (marker === ' ' || marker === '-') oldCount++;
    if (marker === ' ' || marker === '+') newCount++;
  }
  flush();
  return parts;
}

function parsePatch(output: string): GitReviewChange[] {
  if (!output) return [];
  const separator = output.indexOf('\0\0');
  if (separator < 0) throw new HoraeError('INVALID_GIT_DIFF', 'Git did not return a raw patch.');
  const fields = output.slice(0, separator).split('\0');
  const patches = output
    .slice(separator + 2)
    .split(/(?=^diff --git )/m)
    .filter(Boolean);
  if (fields.length !== patches.length * 2)
    throw new HoraeError('INVALID_GIT_DIFF', 'Git patch headers and paths differ.');
  return patches.map((patch, i) => lines(fields[i * 2 + 1]!, patch));
}

function availablePath(path: string) {
  return ProjectPathSchema.safeParse(path).success && !projectPathExclusion(path);
}

async function untrackedChange(root: string, path: string) {
  const entry = resolve(root, path);
  if (!(await lstat(entry)).isFile()) return null;
  if (filesystemPathKey(await realpath(entry)) !== filesystemPathKey(entry)) return null;
  const file = await open(entry, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    if (stat.size > 256 * 1024)
      throw new HoraeError(
        'REVIEW_PATCH_TOO_LARGE',
        `The untracked file ${path} is too large to review.`,
      );
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size)
      throw new HoraeError(
        'REVIEW_INPUT_CHANGED',
        `The file ${path} changed while reading the patch.`,
      );
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        data.subarray(0, bytesRead),
      );
    } catch {
      return null;
    }
    if (text.includes('\0')) return null;
    const content = text.split('\n');
    if (content.at(-1) === '') content.pop();
    const patch =
      `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${content.length} @@\n` +
      content.map((line) => '+' + line).join('\n') +
      '\n';
    return lines(path, patch);
  } finally {
    await file.close();
  }
}

async function trackedChanges(git: GitProject, target: GitReviewTarget) {
  if (target.type === 'uncommitted') {
    const refs = (await git.run(['rev-parse', '--show-object-format'])).trim();
    const empty = createHash(refs === 'sha256' ? 'sha256' : 'sha1')
      .update('tree 0\0')
      .digest('hex');
    const head = (await git.head()) ?? empty;
    return parsePatch(await git.withWorkingDirectory(['diff', ...patchOptions, head, '--']));
  }
  const hash = await git.resolveCommit(target.ref);
  if (target.type === 'base') {
    const head = await git.resolveCommit('HEAD');
    const base = (await git.run(['merge-base', hash, head])).trim();
    return parsePatch(await git.run(['diff', ...patchOptions, base, head, '--']));
  }
  const [, parent] = (await git.run(['rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
  return parsePatch(
    parent
      ? await git.run(['diff', ...patchOptions, parent, hash, '--'])
      : await git.run(['diff-tree', '--root', '--no-commit-id', '-r', ...patchOptions, hash, '--']),
  );
}

export async function captureGitReview(git: GitProject, target: GitReviewTarget) {
  const tracked = await trackedChanges(git, target);
  const changes = tracked.filter(
    (change) => availablePath(change.path) && (change.left.size || change.right.size),
  );
  let omitted = tracked.length - changes.length;
  if (target.type === 'uncommitted') {
    const added = (await git.run(['ls-files', '--others', '--exclude-standard', '-z', '--']))
      .split('\0')
      .filter(Boolean);
    for (const path of added) {
      const change = availablePath(path) ? await untrackedChange(git.root, path) : null;
      if (change && change.right.size) changes.push(change);
      else omitted++;
    }
  }
  return { changes, omitted };
}
