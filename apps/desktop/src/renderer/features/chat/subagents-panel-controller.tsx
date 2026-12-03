import { useLayoutEffect, useRef, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { useSideAgents } from './use-side-agents.js';
export type SubagentsPanelProps = {
  task: UserTaskView;
  onArtifact: (hash: string) => void;
  onAgents: () => void;
};
export function useSubagentsPanelController({ task, onArtifact, onAgents }: SubagentsPanelProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const data = useSideAgents(task, true, retry);
  const list = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const focusTarget = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = focusTarget.current;
    if (target === null) return;
    focusTarget.current = null;
    if (selected) backButton.current?.focus({ preventScroll: true });
    else {
      const row = list.current?.querySelector<HTMLButtonElement>(
        `[data-agent-key="${CSS.escape(target)}"]`,
      );
      (row ?? list.current)?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    }
  }, [selected]);
  const open = (key: string) => {
    focusTarget.current = key;
    setSelected(key);
  };
  const back = () => {
    focusTarget.current = selected;
    setSelected(null);
  };
  return {
    ...data,
    view: task.view,
    onArtifact,
    onAgents,
    selected,
    open,
    back,
    list,
    backButton,
    entry: data.entries.find((item) => item.key === selected),
    refresh: () => setRetry((value) => value + 1),
  };
}
