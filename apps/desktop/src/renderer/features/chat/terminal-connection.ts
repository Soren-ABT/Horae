import type { Terminal } from '@xterm/xterm';
import type { TerminalSessionView } from '../../../../../../packages/contracts/src/terminal-session.js';

// A tab can be reopened while its previous OPEN or CLOSE is still in flight.
let previousClose: Promise<void> = Promise.resolve();

export function connectTerminal(
  taskId: string,
  terminal: Terminal,
  stopped: (message: string) => void,
) {
  let disposed = false;
  let ended = false;
  const request = window.horae.terminalSession;
  const opened = previousClose.then(() =>
    disposed ? null : request({ action: 'OPEN', taskId, cols: terminal.cols, rows: terminal.rows }),
  );
  const finish = (message: string) => {
    if (disposed || ended) return;
    ended = true;
    terminal.options.disableStdin = true;
    stopped(message);
  };
  const failed = (error: unknown) =>
    finish(error instanceof Error ? error.message : '无法连接到本机终端。');

  const receive = async (first: TerminalSessionView | null) => {
    let view = first;
    let after = 0;
    while (!disposed && !ended && view && view.sessionId === first?.sessionId) {
      if (view.outputStart > after) terminal.reset();
      const { output } = view;
      if (output) await new Promise<void>((done) => terminal.write(output, done));
      after = view.outputEnd;
      if (view.state !== 'RUNNING') {
        finish(view.exitCode === null ? '终端已退出。' : `终端已退出（退出码 ${view.exitCode}）。`);
        return;
      }
      if (disposed) return;
      view = await request({ action: 'READ', taskId, after, waitMs: 2_000 });
    }
    finish('终端连接已关闭。');
  };
  void opened.then(receive).catch(failed);

  let writes = Promise.resolve();
  const enqueue = (send: (sessionId: string) => Promise<unknown>) => {
    writes = writes
      .then(async () => {
        const view = await opened;
        if (view && !disposed && !ended) await send(view.sessionId);
      })
      .catch(failed);
  };
  const input = terminal.onData((text) => {
    // The IPC limit is in UTF-16 code units. Keep pasted surrogate pairs together.
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8192, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
      const part = text.slice(start, end);
      enqueue((sessionId) => request({ action: 'INPUT', taskId, sessionId, text: part }));
      start = end;
    }
  });
  const resize = terminal.onResize(({ cols, rows }) =>
    enqueue((sessionId) => request({ action: 'RESIZE', taskId, sessionId, cols, rows })),
  );
  return () => {
    disposed = true;
    input.dispose();
    resize.dispose();
    previousClose = opened
      .then(async (view) => {
        if (view) await request({ action: 'CLOSE', taskId, sessionId: view.sessionId });
      })
      .catch(() => {});
  };
}
