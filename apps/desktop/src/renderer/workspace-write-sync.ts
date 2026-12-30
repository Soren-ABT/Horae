import { useState } from 'react';

interface Actions {
  busy: string;
  isPending(label: string): boolean;
  perform(label: string, job: () => Promise<unknown>): Promise<void>;
}

interface Commit {
  taskId: string;
  revision: number;
  label: string;
}

// These writes always advance the task revision. Releasing the button on
// the IPC reply leaves a gap before the new task snapshot reaches the UI.
// A second write in that gap would carry an obsolete expectedRevision.
const advancesRevision = new Set([
  'project-bind',
  'project-revoke',
  'permission-preset',
  'workspace-enable',
  'resource-root-handoff',
  'migrate-user',
  'research-enable',
  'research-propose',
  'research-check',
]);

export function useWorkspaceWriteSync(
  { id, revision }: { id: string; revision: number },
  actions: Actions,
): Actions {
  const [commit, setCommit] = useState<Commit | null>(null);
  const waiting = commit?.taskId === id && revision <= commit.revision ? commit.label : '';
  return {
    busy: actions.busy || waiting,
    isPending: (label) => (!!waiting && label === waiting) || actions.isPending(label),
    perform(label, job) {
      if (!advancesRevision.has(label)) return actions.perform(label, job);
      if (waiting) return Promise.resolve();
      return actions.perform(label, async () => {
        const result = await job();
        setCommit({ taskId: id, revision, label });
        return result;
      });
    },
  };
}
