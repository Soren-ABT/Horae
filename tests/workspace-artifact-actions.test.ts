import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceArtifactActions } from '../apps/desktop/src/renderer/workspace-artifact-actions.js';

type Ports = Parameters<typeof createWorkspaceArtifactActions>[0];
type Artifact = { hash: string; content: string; size: number };
function deferred() {
  let resolve!: (value: Artifact) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Artifact>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const pending = new Map<string, ReturnType<typeof deferred>>();
  const jobs: Promise<unknown>[] = [];
  const ports = {
    setMessageRead: vi.fn(),
    workspaceReadGeneration: { current: 0 },
    workspaceAlive: { current: true },
    artifactScopeKey: 'authority-and-candidate-A',
    currentArtifactScope: { current: 'authority-and-candidate-A' },
    setPublicArtifact: vi.fn(),
    showWorkspaceTab: vi.fn(),
    setReviewedCandidateHash: vi.fn(),
    candidate: { artifactHash: 'candidate', turnId: 'turn' },
    isPending: () => false,
    perform: (_: string, job: () => Promise<unknown>) => {
      const result = job();
      jobs.push(result);
      return result;
    },
  } as unknown as Ports;
  vi.stubGlobal('window', {
    horae: {
      getArtifact: (hash: string) => {
        const next = deferred();
        pending.set(hash, next);
        return next.promise;
      },
    },
  });
  return { ports, jobs, pending, actions: createWorkspaceArtifactActions(ports) };
}
afterEach(() => vi.unstubAllGlobals());

describe('workspace artifact read ownership', () => {
  it('keeps the latest selected artifact when an earlier read completes late', async () => {
    const f = fixture();
    f.actions.openPublic('first');
    f.actions.openPublic('second');
    f.pending.get('second')!.resolve({ hash: 'second', content: 'new selection', size: 13 });
    await f.jobs[1];
    f.pending.get('first')!.resolve({ hash: 'first', content: 'late selection', size: 14 });
    await f.jobs[0];
    expect(f.ports.setPublicArtifact).toHaveBeenCalledTimes(1);
    expect(f.ports.setPublicArtifact).toHaveBeenCalledWith({
      hash: 'second',
      content: 'new selection',
      size: 13,
    });
    expect(f.ports.showWorkspaceTab).toHaveBeenCalledTimes(1);
  });

  it('does not grant candidate review eligibility after closing its read generation', async () => {
    const f = fixture();
    f.actions.openCandidate();
    f.pending.get('candidate')!.resolve({
      hash: 'candidate',
      size: 1,
      content: JSON.stringify({
        version: 1,
        kind: 'candidate',
        message: 'candidate text',
        frontier: { summary: 'summary', nextSteps: [], unresolved: [] },
        reviewResponse: {
          reviewArtifactHash: 'a'.repeat(64),
          responses: [],
        },
      }),
    });
    // Let the candidate trigger its separately owned review-artifact read.
    await vi.waitFor(() => expect(f.pending.has('a'.repeat(64))).toBe(true));
    f.ports.workspaceReadGeneration.current++;
    f.pending.get('a'.repeat(64))!.resolve({
      hash: 'a'.repeat(64),
      size: 1,
      content: JSON.stringify({
        version: 1,
        kind: 'review',
        message: 'Saved review',
        frontier: { summary: 'summary', nextSteps: [], unresolved: [] },
      }),
    });
    await Promise.all(f.jobs);
    expect(f.ports.setReviewedCandidateHash).not.toHaveBeenCalled();
    expect(f.ports.setPublicArtifact).not.toHaveBeenCalled();
    expect(f.ports.showWorkspaceTab).not.toHaveBeenCalled();
  });

  it('suppresses a late failed read after the workspace has unmounted', async () => {
    const f = fixture();
    f.actions.openPublic('unmounted');
    f.ports.workspaceAlive.current = false;
    f.ports.workspaceReadGeneration.current++;
    f.pending.get('unmounted')!.reject(new Error('LATE_READ_FAILURE'));
    await expect(f.jobs[0]).resolves.toBeUndefined();
    expect(f.ports.setPublicArtifact).not.toHaveBeenCalled();
    expect(f.ports.showWorkspaceTab).not.toHaveBeenCalled();
  });

  it('ignores an old candidate or authority scope even before a replacement read starts', async () => {
    const f = fixture();
    f.actions.openPublic('before-authority-change');
    f.ports.currentArtifactScope.current = 'authority-and-candidate-B';
    f.pending
      .get('before-authority-change')!
      .resolve({ hash: 'before-authority-change', content: 'old scope', size: 9 });
    await f.jobs[0];
    expect(f.ports.setPublicArtifact).not.toHaveBeenCalled();
    expect(f.ports.setReviewedCandidateHash).not.toHaveBeenCalled();
  });
});
