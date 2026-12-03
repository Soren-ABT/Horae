import { lazy, Suspense } from 'react';

const InteractiveTerminal = lazy(() => import('./interactive-terminal.js'));

export function TerminalPanel({ taskId, active }: { taskId: string; active: boolean }) {
  return (
    <section className="side-terminal" aria-label="终端" hidden={!active}>
      <Suspense fallback={null}>
        <InteractiveTerminal taskId={taskId} active={active} />
      </Suspense>
    </section>
  );
}
