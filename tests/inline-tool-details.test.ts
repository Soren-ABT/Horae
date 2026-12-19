import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopApi } from '../apps/desktop/src/shared/types.js';
import type { ExecutionLogPage } from '../packages/contracts/src/user-execution.js';
import type { ActivityRow } from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import { activityWindow } from '../apps/desktop/src/renderer/features/chat/activity-inline.js';
import { FileSnapshot } from '../apps/desktop/src/renderer/features/chat/recorded-file-read-view.js';
import { readableReason } from '../apps/desktop/src/renderer/features/chat/tool-detail-controls.js';
import {
  findCommand,
  initialChannel,
  LOG_BYTES,
  readSavedLog,
  type CommandJob,
} from '../apps/desktop/src/renderer/features/chat/command-log.js';

function fixture(bytes: Buffer, change?: Partial<ExecutionLogPage>) {
  const job = {
    id: 'job',
    output: {
      stdoutBytes: bytes.length,
      stdoutHash: 'hash',
      stderrBytes: 17,
      stderrHash: 'stderr',
      observation: { exitCode: 0, oomKilled: false },
    },
  } as CommandJob;
  const read: DesktopApi['getExecutionLog'] = async ({
    jobId,
    stream,
    offsetBytes = 0,
    maxBytes = LOG_BYTES,
  }) => {
    const last = Math.min(offsetBytes + maxBytes, bytes.length);
    return {
      jobId,
      stream,
      artifactHash: 'hash',
      offsetBytes,
      totalBytes: bytes.length,
      bytesRead: last - offsetBytes,
      nextOffsetBytes: last < bytes.length ? last : null,
      encoding: 'utf8-replacement',
      completeness: 'NOT_PROVEN',
      truncated: false,
      content: bytes.subarray(offsetBytes, last).toString('utf8'),
      ...change,
    };
  };
  const api = { getExecutionLog: vi.fn(read) };
  const abort = new AbortController();
  return {
    api,
    job,
    abort,
    at: (offset: number) => readSavedLog(api, 'task', job, 'stdout', offset, abort.signal),
  };
}

describe('inline command output', () => {
  it('loads a normal page in one read, never fetching remaining logs eagerly', async () => {
    const { at, api } = fixture(Buffer.alloc(LOG_BYTES * 5, 65));
    expect(await at(2 * LOG_BYTES)).toBe('A'.repeat(LOG_BYTES));
    expect(api.getExecutionLog).toHaveBeenCalledTimes(1);
    expect(api.getExecutionLog).toHaveBeenCalledWith({
      taskId: 'task',
      jobId: 'job',
      stream: 'stdout',
      offsetBytes: 2 * LOG_BYTES,
      maxBytes: LOG_BYTES,
    });
  });
  it.each(['á', '汉', '🚲', '\uFFFD'])(
    'preserves a split %s exactly once at every byte boundary',
    async (char) => {
      for (let split = 1; split < Buffer.byteLength(char); split++) {
        const prefix = 'a'.repeat(LOG_BYTES - split - 4) + '🪐';
        const tail = '谢谢\n';
        const { at } = fixture(Buffer.from(prefix + char + tail));
        expect(await at(LOG_BYTES)).toBe(tail);
        expect(await at(0)).toBe(prefix + char);
      }
    },
  );
  it('keeps malformed input distinct from valid code points next to the seam', async () => {
    const bytes = Buffer.concat([Buffer.alloc(LOG_BYTES - 1, 65), Buffer.from([255, 128, 92, 10])]);
    const { at } = fixture(bytes);
    expect((await at(0)) + (await at(LOG_BYTES))).toBe(bytes.toString('utf8'));
  });
  it('leaves the last character on the final page if it would otherwise look empty', async () => {
    const prefix = 'a'.repeat(LOG_BYTES - 2);
    const { at } = fixture(Buffer.from(prefix + '完'));
    expect(await at(0)).toBe(prefix);
    expect(await at(LOG_BYTES)).toBe('完');
  });
  it.each([
    { jobId: 'other' },
    { stream: 'stderr' as const },
    { artifactHash: 'other' },
    { offsetBytes: 8 },
    { totalBytes: 5 },
  ])('discards mismatched output %o', async (mismatch) => {
    const { at } = fixture(Buffer.from('sensitive'), mismatch);
    await expect(at(0)).rejects.toThrow();
  });
  it('aborts lookups after closing a disclosure', async () => {
    const { api, at, abort } = fixture(Buffer.from('unread'));
    abort.abort();
    await expect(at(0)).rejects.toThrow();
    expect(api.getExecutionLog).not.toHaveBeenCalled();
  });
  it('stops if the execution cursor is stuck and ignores another task with the same id', async () => {
    const getUserExecutions = vi.fn(async () => ({
      nextAfterJobId: 'same',
      jobs: [{ taskId: 'other', toolRequestId: 'r' }],
    }));
    await expect(
      findCommand(
        { getUserExecutions } as unknown as DesktopApi,
        'task',
        'r',
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(getUserExecutions).toHaveBeenCalledTimes(2);
  });
  it('prioritizes recorded errors for a failed command, and stdout for a successful one', () => {
    const {
      job: { output },
    } = fixture(Buffer.from('result'));
    expect(initialChannel('OK', output)).toBe('stdout');
    expect(initialChannel('FAILED', output)).toBe('stderr');
    output!.observation.exitCode = 2;
    expect(initialChannel('OK', output)).toBe('stderr');
    output!.stderrBytes = 0;
    expect(initialChannel('FAILED', output)).toBe('stdout');
  });
  it('keeps an inspected row in the filtered list even as it finishes', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      key: String(i),
      status: i === 8 ? 'FAILED' : 'OK',
    })) as ActivityRow[];
    const filtered = activityWindow(rows, false, true, new Set(['9']));
    expect(filtered.shown.map((r) => r.key)).toEqual(['8', '9']);
    expect(activityWindow(rows, false, true).shown.map((r) => r.key)).toEqual(['8']);
  });
  it('presents policy and deadline reasons in ordinary wording and preserves unknown reasons', () => {
    expect(readableReason('TOOL_DENIED_BY_POLICY')).toContain('策略');
    expect(readableReason('EXECUTION_DEADLINE')).toContain('时限');
    expect(readableReason('Custom message')).toBe('Custom message');
  });
});

describe('historical file preview', () => {
  function snapshot(text: string, offsetBytes = 0, truncated = false) {
    return renderToStaticMarkup(
      createElement(FileSnapshot, {
        path: 'src/demo.ts',
        value: { text, bytesRead: Buffer.byteLength(text), offsetBytes, truncated },
      }),
    );
  }
  it('presents selectable code with decorative line numbers and no injected HTML', () => {
    const html = snapshot('const x = 1;\n"<iframe>"\n');
    expect(html).toContain('code-token is-keyword');
    expect(html).toContain('data-line="2"');
    expect(html).not.toContain('data-line="3"');
    expect(html).not.toContain('<iframe>');
    expect(html).toContain('复制文件内容');
    expect(html).toContain('文件自动换行');
  });
  it('never implies a full file or absolute line numbers for a middle excerpt', () => {
    const html = snapshot('first\nsecond\n', 71);
    expect(html).toContain('复制读取片段');
    expect(html).toContain('字节偏移 71');
    expect(html).toContain('部分文件');
    expect(html).not.toContain('data-line=');
    expect(html).not.toContain('复制文件内容');
  });
  it('does not create thousands of rows or offer controls on an empty read', () => {
    expect(snapshot('x\n'.repeat(2500))).not.toContain('data-line=');
    expect(snapshot('')).not.toContain('<button');
  });
});
