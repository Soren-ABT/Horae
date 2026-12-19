import type { ActivityEntry } from '../../../../../../packages/contracts/src/activity.js';
import type {
  ExecutionJob,
  ExecutionLogPage,
} from '../../../../../../packages/contracts/src/user-execution.js';
import type { DesktopApi } from '../../../shared/types.js';
import { t } from '../../i18n.js';

export type Channel = ExecutionLogPage['stream'];
export type CommandJob = Pick<ExecutionJob, 'id' | 'output'>;
export const LOG_BYTES = 16384;

export function initialChannel(
  status: ActivityEntry['status'],
  output: ExecutionJob['output'],
): Channel {
  if (!output?.stderrBytes) return 'stdout';
  return !output.stdoutBytes ||
    status === 'FAILED' ||
    output.observation.exitCode ||
    output.observation.oomKilled
    ? 'stderr'
    : 'stdout';
}

export async function findCommand(
  api: Pick<DesktopApi, 'getUserExecutions'>,
  taskId: string,
  requestId: string,
  signal: AbortSignal,
): Promise<CommandJob | null> {
  const visited = new Set<string>();
  let after: string | null = null;
  while (true) {
    signal.throwIfAborted();
    const list = await api.getUserExecutions({
      taskId,
      limit: 20,
      ...(after ? { afterJobId: after } : {}),
    });
    const found = list.jobs.find((j) => j.taskId === taskId && j.toolRequestId === requestId);
    if (found) return { id: found.id, output: found.output };
    after = list.nextAfterJobId;
    if (!after) return null;
    if (visited.has(after)) throw new Error(t('无法加载这次命令的记录。'));
    visited.add(after);
  }
}

// The kernel decodes each byte page independently. If a UTF-8 code point
// straddles the boundary, assign it to the page containing its first byte,
// except when this would leave an entirely empty last page.
// Keep real U+FFFD characters, including those from malformed input, intact.
async function splitCharacter(
  read: (offset: number, size: number) => Promise<ExecutionLogPage>,
  at: number,
) {
  const [before, after, across] = await Promise.all([
    read(at - 3, 3),
    read(at, 3),
    read(at - 3, 6),
  ]);
  const left = before.content;
  const right = after.content;
  const both = across.content;
  if (!left.endsWith('\uFFFD') || !right.startsWith('\uFFFD') || both === left + right) return;
  const point = both.codePointAt(left.length - 1);
  if (!point || point < 128) return;
  const char = String.fromCodePoint(point);
  const prefix = left.slice(0, -1) + char;
  const skip = prefix.length + right.length - both.length;
  if (skip < 1 || skip > 3 || !right.startsWith('\uFFFD'.repeat(skip))) return;
  if (both === prefix + right.slice(skip)) return { char, skip };
}

export async function readSavedLog(
  api: Pick<DesktopApi, 'getExecutionLog'>,
  taskId: string,
  job: CommandJob,
  stream: Channel,
  offset: number,
  signal: AbortSignal,
) {
  const output = job.output;
  if (!output) throw new Error(t('没有已保存的命令输出。'));
  const hash = stream === 'stdout' ? output.stdoutHash : output.stderrHash;
  const total = stream === 'stdout' ? output.stdoutBytes : output.stderrBytes;
  async function read(offsetBytes: number, maxBytes: number) {
    signal.throwIfAborted();
    const page = await api.getExecutionLog({
      taskId,
      jobId: job.id,
      stream,
      offsetBytes,
      maxBytes,
    });
    signal.throwIfAborted();
    if (
      page.jobId !== job.id ||
      page.stream !== stream ||
      page.offsetBytes !== offsetBytes ||
      page.artifactHash !== hash ||
      page.totalBytes !== total ||
      page.bytesRead !== Math.min(maxBytes, total - offsetBytes)
    )
      throw new Error(t('无法加载这段输出。'));
    return page;
  }
  const page = await read(offset, LOG_BYTES);
  let text = page.content;
  if (offset >= 3 && text.startsWith('\uFFFD')) {
    const split = await splitCharacter(read, offset);
    if (split) text = split.skip === total - offset ? split.char : text.slice(split.skip);
  }
  const end = offset + page.bytesRead;
  if (end < total && text.endsWith('\uFFFD')) {
    const split = await splitCharacter(read, end);
    if (split) text = text.slice(0, -1) + (split.skip === total - end ? '' : split.char);
  }
  return text;
}
