import { expect, test, vi } from 'vitest';
import type { WorkspaceFilePage } from '../packages/contracts/src/workspace.js';
import { readWorkspaceDiagnostics } from '../apps/desktop/src/main/workspace-language-service.js';

test('runs local TypeScript semantic diagnostics against the authorized document revision', async () => {
  const path = 'src/main.ts';
  const text = "const n: number = 'bad';\nconst rows = [n];\nrows.map(x => x.toFixed(1));\n";
  const revisionHash = 'a'.repeat(64);
  const artifactHash = 'b'.repeat(64);
  const getUserWorkspaceFile = vi.fn(async (): Promise<WorkspaceFilePage> => ({
    workspaceId: 'workspace',
    revisionHash,
    path,
    side: 'HEAD',
    artifactHash,
    fileBytes: Buffer.byteLength(text),
    offsetBytes: 0,
    bytesRead: Buffer.byteLength(text),
    text,
    nextOffsetBytes: null,
    truncated: false,
    missing: false,
  }));
  const result = await readWorkspaceDiagnostics(
    { getUserWorkspaceFile },
    { taskId: 'task', path, revisionHash, offset: 0, limit: 30 },
  );
  expect(getUserWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({ taskId: 'task', path, revisionHash, side: 'HEAD' }),
  );
  expect(result).toMatchObject({
    status: 'READY',
    artifactHash,
    revisionHash,
    provider: { name: 'typescript' },
    nextOffset: null,
  });
  expect(result.items).toMatchObject([
    { code: 'TS2322', severity: 'ERROR', start: { line: 0, character: 6 } },
  ]);
});
