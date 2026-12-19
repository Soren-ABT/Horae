import { describe, expect, it } from 'vitest';
import {
  DesktopCallSchema,
  isTrustedDocument,
  rendererCsp,
} from '../apps/desktop/src/shared/security.js';
import { usdPerMillionRate, usdToMicroUsd } from '../apps/desktop/src/renderer/pricing-input.js';
import {
  canReconcileModel,
  canResumeLocalProject,
} from '../apps/desktop/src/renderer/presentation.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { TaskView } from '../packages/kernel/src/index.js';

describe('desktop privilege bridge', () => {
  it('limits window menus to editor roles and bounded zoom intents without arbitrary native arguments', () => {
    for (const action of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
      expect(DesktopCallSchema.safeParse({ method: 'windowEdit', args: { action } }).success).toBe(
        true,
      );
    for (const action of ['in', 'out', 'reset'])
      expect(DesktopCallSchema.safeParse({ method: 'windowZoom', args: { action } }).success).toBe(
        true,
      );
    for (const call of [
      { method: 'windowEdit', args: { action: 'executeJavaScript' } },
      { method: 'windowEdit', args: { action: 'paste', text: 'forged native payload' } },
      { method: 'windowZoom', args: { action: 'in', factor: 1000 } },
      { method: 'windowZoom', args: { action: 'setZoomFactor' } },
    ])
      expect(DesktopCallSchema.safeParse(call).success).toBe(false);
  });
  it('only lets the native PDF picker choose paths and keeps recovery tied to its existing request', () => {
    const requestId = 'pdf-import-1';
    expect(
      DesktopCallSchema.safeParse({ method: 'importKnowledgePdfs', args: { requestId } }).success,
    ).toBe(true);
    for (const extra of [
      { filePaths: ['E:\\private\\paper.pdf'] },
      { rootPath: 'E:\\private' },
      { label: 'Forged import' },
      { command: 'node' },
      { profileHash: 'a'.repeat(64) },
      { state: 'READY' },
      { taskId: 'task-1' },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'importKnowledgePdfs',
          args: { requestId, ...extra },
        }).success,
      ).toBe(false);
    for (const method of ['cancelKnowledgePdfImport', 'resumeKnowledgePdfImport']) {
      expect(
        DesktopCallSchema.safeParse({ method, args: { requestId, expectedRevision: 1 } }).success,
      ).toBe(true);
      expect(DesktopCallSchema.safeParse({ method, args: { requestId } }).success).toBe(false);
      expect(
        DesktopCallSchema.safeParse({ method, args: { requestId, expectedRevision: 0 } }).success,
      ).toBe(false);
      expect(
        DesktopCallSchema.safeParse({
          method,
          args: { requestId, expectedRevision: 1, filePaths: ['other.pdf'] },
        }).success,
      ).toBe(false);
    }
    expect(
      DesktopCallSchema.safeParse({ method: 'getKnowledgePdfImport', args: { requestId } }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'listKnowledgePdfImports', args: { limit: 20 } })
        .success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'listKnowledgePdfImports', args: { limit: 21 } })
        .success,
    ).toBe(false);
  });
  it('requires registered document identity and exact scope for PDF images and human text pages', () => {
    const identity = {
      collectionId: 'collection-1',
      generationHash: 'a'.repeat(64),
      documentId: 'b'.repeat(64),
    };
    const library = { kind: 'LIBRARY' };
    const task = { kind: 'TASK', taskId: 'task-1', expectedAuthorizationVersion: 2 };
    for (const scope of [library, task]) {
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgeDocument',
          args: { ...identity, scope },
        }).success,
      ).toBe(true);
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgePdfPage',
          args: { ...identity, scope, pageIndex: 0 },
        }).success,
      ).toBe(true);
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgeDocumentTextPage',
          args: { ...identity, scope, offsetBytes: 16384, maxBytes: 16384, pageIndex: 0 },
        }).success,
      ).toBe(true);
    }
    for (const scope of [
      { kind: 'TASK', taskId: 'task-1' },
      { kind: 'TASK', taskId: 'task-1', expectedAuthorizationVersion: 0 },
      { kind: 'LIBRARY', taskId: 'task-1' },
      { ...task, collectionId: 'other' },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgePdfPage',
          args: { ...identity, scope, pageIndex: 0 },
        }).success,
      ).toBe(false);
    for (const extra of [
      { artifactHash: 'c'.repeat(64) },
      { originalHash: 'c'.repeat(64) },
      { filePath: 'E:\\private\\paper.pdf' },
      { url: 'https://example.org/paper.pdf' },
      { renderProfileHash: 'c'.repeat(64) },
      { authorized: true },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgePdfPage',
          args: { ...identity, scope: library, pageIndex: 0, ...extra },
        }).success,
      ).toBe(false);
    for (const pageIndex of [-1, 512, 0.5])
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgePdfPage',
          args: { ...identity, scope: library, pageIndex },
        }).success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getKnowledgeDocumentTextPage',
        args: { ...identity, scope: library, maxBytes: 16385 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getKnowledgeDocumentTextPage',
        args: { ...identity, scope: library, offsetBytes: -1 },
      }).success,
    ).toBe(false);
  });
  it('keeps research reads and source scanning bounded and unable to claim authority', () => {
    for (const [method, args] of [
      ['getUserResearch', { taskId: 'task-1' }],
      ['readUserResearch', { taskId: 'task-1', section: 'sources', offset: 0, limit: 16 }],
      [
        'getUserResearchSources',
        { taskId: 'task-1', query: 'data', limit: 32, cursor: 'a'.repeat(64) },
      ],
    ] as const) {
      expect(DesktopCallSchema.safeParse({ method, args }).success).toBe(true);
      for (const extra of [
        { rootPath: 'C:/private' },
        { scope: { kind: 'project', projectId: 'other' } },
        { workUnitId: 'local-reasoning' },
        { artifactHash: 'b'.repeat(64) },
        { sourceApproved: true },
        { authorizationVersion: 10 },
        { runId: 'run-1' },
      ])
        expect(DesktopCallSchema.safeParse({ method, args: { ...args, ...extra } }).success).toBe(
          false,
        );
    }
    for (const args of [
      { taskId: 'task-1', cursor: 'a'.repeat(63) },
      { taskId: 'task-1', cursor: { offset: 0, catalogHash: 'a'.repeat(64) } },
      { taskId: 'task-1', limit: 33 },
      { taskId: 'task-1', query: 'x'.repeat(257) },
      { taskId: 'task-1', scannedBytes: 0 },
    ])
      expect(DesktopCallSchema.safeParse({ method: 'getUserResearchSources', args }).success).toBe(
        false,
      );
  });
  it('does not let research writes carry runtime authority or fabricated check results', () => {
    const dossier = { id: 'dossier-1', revision: 1, artifactHash: 'b'.repeat(64) };
    const draft = {
      title: 'Research',
      claims: [],
      sources: [],
      analyses: [],
      links: [],
      unresolved: [],
    };
    for (const [method, args] of [
      [
        'enableUserResearch',
        { taskId: 'task-1', expectedRevision: 1, reason: 'Review provenance' },
      ],
      [
        'proposeUserResearch',
        {
          taskId: 'task-1',
          expectedRevision: 1,
          expectedPolicyRevision: 1,
          dossierId: 'dossier-1',
          expectedDossierRevision: 0,
          draft,
        },
      ],
      [
        'patchUserResearch',
        {
          taskId: 'task-1',
          expectedRevision: 1,
          expectedPolicyRevision: 1,
          dossierId: 'dossier-1',
          expectedDossierRevision: 1,
          patch: { title: 'Updated' },
        },
      ],
      [
        'checkUserResearch',
        { taskId: 'task-1', expectedRevision: 1, expectedPolicyRevision: 1, dossier },
      ],
    ] as const) {
      expect(DesktopCallSchema.safeParse({ method, args }).success).toBe(true);
      for (const extra of [
        { budgetMicroUsd: 1 },
        { allowedTools: ['workspace.run'] },
        { status: 'PASS' },
        { deliveryEligible: true },
        { unknownCoverage: [] },
        { checkId: 'supplied-check' },
        { openRun: true },
        { candidateAssociation: { turnId: 'turn-1', artifactHash: 'a'.repeat(64) } },
      ])
        expect(DesktopCallSchema.safeParse({ method, args: { ...args, ...extra } }).success).toBe(
          false,
        );
    }
    expect(
      DesktopCallSchema.safeParse({
        method: 'readUserResearch',
        args: { taskId: 'task-1', limit: 17 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'checkUserResearch',
        args: {
          taskId: 'task-1',
          expectedRevision: 1,
          expectedPolicyRevision: 1,
          dossier: { ...dossier, artifactHash: 'invalid' },
        },
      }).success,
    ).toBe(false);
  });
  it('bounds public message searches without accepting other scopes or caller-issued scan state', () => {
    const args = {
      taskId: 'task-1',
      query: '原文 needle',
      role: 'all',
      history: 'all',
      limit: 20,
      cursor: 'a'.repeat(64),
    };
    for (const valid of [
      args,
      { taskId: 'task-1', query: '  needle  ' },
      { ...args, role: 'user', history: 'current-at-start', limit: 1 },
      { ...args, role: 'assistant', query: 'x'.repeat(256), limit: 50 },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'queryUserMessages', args: valid }).success,
      ).toBe(true);
    for (const injection of [
      { taskId: undefined },
      { taskId: ['task-1', 'task-2'] },
      { query: '   ' },
      { query: 'x'.repeat(257) },
      { role: 'tool' },
      { history: 'current' },
      { limit: 0 },
      { limit: 51 },
      { cursor: 'a'.repeat(63) },
      { cursor: { catalogHash: 'a'.repeat(64), offset: 20 } },
      { scope: { kind: 'task', taskId: 'task-2' } },
      { projectId: 'project-1' },
      { workUnitId: 'reasoning-1' },
      { includeTools: true },
      { artifactHash: 'b'.repeat(64) },
      { rootPath: 'C:/private' },
      { maxSequence: 999 },
      { scannedBytes: 0 },
      { matchedSoFar: 100 },
      { snapshot: { authorizationVersion: 3 } },
      { authorizationVersion: 3 },
      { allowedTools: ['workspace.run'] },
      { runPolicy: { maxSteps: 100 } },
      { budgetMicroUsd: 1_000_000 },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'queryUserMessages',
          args: { ...args, ...injection },
        }).success,
      ).toBe(false);
  });
  it('keeps root-goal and message source identities separate at the readonly bridge', () => {
    const root = { kind: 'ROOT_GOAL', taskId: 'task-1', contentHash: 'a'.repeat(64) };
    const message = {
      kind: 'MESSAGE',
      taskId: 'task-1',
      messageId: 'message-1',
      sequence: 1,
      artifactHash: 'b'.repeat(64),
    };
    for (const source of [root, message, { ...message, sequence: 2000 }])
      expect(
        DesktopCallSchema.safeParse({ method: 'openUserMessageSearchSource', args: { source } })
          .success,
      ).toBe(true);
    // The actor separately checks actual task/message membership. The bridge
    // rejects mixed source kinds and attempts to replace that check with scope fields.
    for (const source of [
      { ...root, contentHash: undefined },
      { ...root, artifactHash: 'a'.repeat(64) },
      { ...root, sequence: 0, messageId: 'message-1' },
      { ...message, contentHash: 'b'.repeat(64) },
      { ...message, messageId: undefined },
      { ...message, taskId: undefined },
      { ...message, artifactHash: 'invalid' },
      { ...message, sequence: 0 },
      { ...message, sequence: 1.5 },
      { ...message, sequence: 2001 },
      { ...message, kind: 'TOOL_RESULT' },
      { ...message, workUnitId: 'reasoning-1' },
      { ...message, projectId: 'project-1' },
      { ...message, scope: { taskId: 'task-2' } },
      { ...message, authorizationVersion: 3 },
      { ...message, text: 'renderer supplied replacement' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'openUserMessageSearchSource', args: { source } })
          .success,
      ).toBe(false);
    for (const injection of [
      { taskId: 'task-2' },
      { artifactHash: 'c'.repeat(64) },
      { scope: { taskId: 'task-2' } },
      { decision: 'APPROVE' },
      { reviewedCandidateHash: 'b'.repeat(64) },
      { allowedTools: ['project.read'] },
      { maxBytes: 64 * 1024 * 1024 },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'openUserMessageSearchSource',
          args: { source: message, ...injection },
        }).success,
      ).toBe(false);
  });
  it('bounds navigation searches to metadata filters without accepting execution authority', () => {
    const cursor = { catalogHash: 'a'.repeat(64), offset: 20 };
    const args = {
      realm: 'conversations',
      query: 'paper',
      limit: 20,
      includeArchived: true,
      projectId: null,
      cursor,
    };
    for (const valid of [
      args,
      { realm: 'conversations', projectId: 'project-1' },
      { realm: 'projects' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'queryNavigationIndex', args: valid }).success,
      ).toBe(true);
    for (const injection of [
      { allowedTools: ['workspace.run'] },
      { budgetMicroUsd: 1_000_000 },
      { runId: 'run-1' },
      { ownerEpoch: 2 },
      { authorizationVersion: 2 },
      { status: 'ACCEPTED' },
      { rootPath: 'C:/private' },
      { connectionId: 'connection-1' },
      { limit: 51 },
      { query: 'a'.repeat(257) },
      { cursor: { ...cursor, authorizationVersion: 2 } },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'queryNavigationIndex',
          args: { ...args, ...injection },
        }).success,
      ).toBe(false);
    for (const invalid of [
      { realm: 'projects', includeArchived: false },
      { realm: 'projects', projectId: null },
      { realm: 'messages' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'queryNavigationIndex', args: invalid }).success,
      ).toBe(false);
  });
  it('pins filename searches to registered snapshot scopes and rejects renderer-issued grants', () => {
    const snapshot = { snapshotId: 'snapshot-1', manifestHash: 'b'.repeat(64) };
    const navigationScope = {
      kind: 'navigation',
      projectId: 'project-1',
      projectRevision: 3,
      rootId: 'root-1',
      ...snapshot,
    };
    const taskScope = { kind: 'task', taskId: 'task-1', ...snapshot };
    const cursor = { catalogHash: 'c'.repeat(64), offset: 50 };
    for (const scope of [navigationScope, taskScope]) {
      const args = { scope, query: 'README', limit: 50, cursor };
      expect(DesktopCallSchema.safeParse({ method: 'queryProjectFileNames', args }).success).toBe(
        true,
      );
      for (const injection of [
        { allowedTools: ['project.read'] },
        { authorizationVersion: 2 },
        { ownerEpoch: 2 },
        { runPolicy: { maxSteps: 10 } },
        { rootPath: 'C:/private' },
        { side: 'HEAD' },
        { cursor: { ...cursor, allowedTools: ['workspace.read'] } },
        { scope: { ...scope, rootPath: 'C:/private' } },
        { scope: { ...scope, authorizationVersion: 2 } },
        { scope: { ...scope, workspaceRevisionHash: 'd'.repeat(64) } },
      ])
        expect(
          DesktopCallSchema.safeParse({
            method: 'queryProjectFileNames',
            args: { ...args, ...injection },
          }).success,
        ).toBe(false);
    }
    const { projectRevision: _revision, ...withoutRevision } = navigationScope;
    for (const scope of [
      withoutRevision,
      { ...navigationScope, projectRevision: 0 },
      { ...navigationScope, taskId: 'task-1' },
      { ...taskScope, projectId: 'project-1' },
      { kind: 'task', taskId: 'task-1' },
      { kind: 'workspace', taskId: 'task-1', ...snapshot },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'queryProjectFileNames', args: { scope } }).success,
      ).toBe(false);
  });
  it('requires scoped submission and stop identities without accepting renderer-issued authority', () => {
    const args = {
      submissionId: 'submission-1',
      taskId: 'task-1',
      message: 'Continue within the existing task budget.',
      intent: 'ADVANCE',
      expectedInputVersion: 1,
      expectedContractVersion: 1,
      expectedAuthorizationVersion: 1,
      expectedOwnerEpoch: 1,
      expectedRunId: null,
      runPolicy: { maxSteps: 2 },
    };
    expect(DesktopCallSchema.safeParse({ method: 'submitUserMessage', args }).success).toBe(true);
    for (const injection of [
      { status: 'APPLIED' },
      { receipt: { status: 'APPLIED' } },
      { budgetMicroUsd: 1_000_000 },
      { allowedTools: ['shell'] },
      { runPolicy: { maxSteps: 201 } },
      { runPolicy: { maxSteps: 1, bypassBudget: true } },
      { intent: 'SAVE', runPolicy: { maxSteps: 1 } },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'submitUserMessage',
          args: { ...args, ...injection },
        }).success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'stopUserTask',
        args: {
          taskId: 'task-1',
          expectedRunId: 'run-1',
          expectedOwnerEpoch: 2,
          action: 'CANCEL',
        },
      }).success,
    ).toBe(true);
    for (const unsafe of [
      { taskId: 'task-1', action: 'CANCEL' },
      { taskId: 'task-1', expectedRunId: 'run-1', action: 'INTERRUPT' },
      {
        taskId: 'task-1',
        expectedRunId: 'run-1',
        expectedOwnerEpoch: 2,
        action: 'CANCEL',
        allSuccessors: true,
      },
    ])
      expect(DesktopCallSchema.safeParse({ method: 'stopUserTask', args: unsafe }).success).toBe(
        false,
      );
  });
  it('keeps inbox application pinned to the selected head and bounds receipt queries', () => {
    const args = {
      taskId: 'task-1',
      expectedSubmissionId: 'submission-1',
      expectedRunId: null,
      expectedOwnerEpoch: 1,
    };
    expect(DesktopCallSchema.safeParse({ method: 'applyUserInbox', args }).success).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'applyUserInbox', args: { taskId: 'task-1' } }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'applyUserInbox',
        args: { ...args, runPolicy: { maxSteps: 200 } },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'getUserInbox', args: { taskId: 'task-1', limit: 51 } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserSubmission',
        args: { taskId: 'task-1', submissionId: 'submission-1' },
      }).success,
    ).toBe(true);
  });
  it('keeps knowledge import behind the native picker and rejects renderer-selected servers or paths', () => {
    expect(DesktopCallSchema.safeParse({ method: 'importKnowledgeCollection' }).success).toBe(true);
    for (const args of [
      { rootPath: 'C:/' },
      { label: 'spoofed' },
      { command: 'node', args: ['server.js'] },
      { serverUrl: 'https://untrusted.invalid/mcp' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'importKnowledgeCollection', args }).success,
      ).toBe(false);
    const scope = {
      taskId: 'task-1',
      expectedRevision: 1,
      collectionId: 'docs-1',
      generationHash: 'a'.repeat(64),
    };
    expect(DesktopCallSchema.safeParse({ method: 'bindUserKnowledge', args: scope }).success).toBe(
      true,
    );
    for (const extra of [
      { catalogHash: 'b'.repeat(64) },
      { allowedTools: ['shell'] },
      { authorizationVersion: 999 },
      { rootPath: 'C:/' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'bindUserKnowledge', args: { ...scope, ...extra } })
          .success,
      ).toBe(false);
  });
  it('pins knowledge list pages and revocation to explicit identities', () => {
    const args = { collectionId: 'docs-1', generationHash: 'a'.repeat(64), limit: 50 };
    expect(DesktopCallSchema.safeParse({ method: 'getKnowledgeCollection', args }).success).toBe(
      true,
    );
    for (const extra of [
      { generationHash: 'latest' },
      { afterDocumentId: '../../secret' },
      { limit: 101 },
      { artifactHash: 'b'.repeat(64) },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'getKnowledgeCollection',
          args: { ...args, ...extra },
        }).success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserKnowledge',
        args: { taskId: 'task-1', expectedRevision: 3, expectedAuthorizationVersion: 2 },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserKnowledge',
        args: { taskId: 'task-1', expectedRevision: 3 },
      }).success,
    ).toBe(false);
  });
  it('accepts only the packaged application document', () => {
    expect(isTrustedDocument('app://local/index.html')).toBe(true);
    for (const url of [
      'https://local/index.html',
      'app://remote/index.html',
      'app://local/other.html',
      'app://user@local/index.html',
      'file:///index.html',
      'app://local:123/index.html',
      'javascript:alert(1)',
    ])
      expect(isTrustedDocument(url)).toBe(false);
  });
  it('rejects arbitrary tool invocation and injected completion status', () => {
    expect(DesktopCallSchema.safeParse({ method: 'exec', args: 'whoami' }).success).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'createTask',
        args: { mode: 'coding', budgetLimit: 20, status: 'ACCEPTED' },
      }).success,
    ).toBe(false);
    expect(DesktopCallSchema.safeParse({ method: 'runTask', args: '../../secret' }).success).toBe(
      false,
    );
    expect(
      DesktopCallSchema.safeParse({ method: 'getArtifact', args: 'C:/secret.txt' }).success,
    ).toBe(false);
  });
  it('uses bounded explicit methods and denies renderer network connections', () => {
    expect(
      DesktopCallSchema.parse({ method: 'createTask', args: { mode: 'research', budgetLimit: 20 } })
        .method,
    ).toBe('createTask');
    expect(
      DesktopCallSchema.safeParse({
        method: 'saveConnection',
        args: { provider: 'openai', label: 'a', model: 'b', apiKey: 'x'.repeat(20000) },
      }).success,
    ).toBe(false);
    expect(rendererCsp).toContain("connect-src 'none'");
    expect(rendererCsp).not.toContain('unsafe-inline');
    expect(rendererCsp).not.toContain('unsafe-eval');
  });
  it('restricts execution controls to registered environments and task-scoped ledger operations', () => {
    expect(DesktopCallSchema.safeParse({ method: 'getExecutionEnvironment' }).success).toBe(true);
    const reference = { taskId: 'task-1', expectedRevision: 2 };
    const authorization = {
      ...reference,
      environmentId: 'node24-bookworm-offline',
      environmentRevision: 1,
    };
    expect(
      DesktopCallSchema.safeParse({ method: 'enableUserExecution', args: authorization }).success,
    ).toBe(true);
    for (const injection of [
      { imageId: 'unreviewed-image' },
      { dockerFlags: ['--privileged'] },
      { socket: 'tcp://remote:2375' },
      { argv: ['whoami'] },
      { mounts: ['C:/'] },
      { env: { SECRET: 'value' } },
    ]) {
      expect(
        DesktopCallSchema.safeParse({ method: 'getExecutionEnvironment', args: injection }).success,
      ).toBe(false);
      expect(
        DesktopCallSchema.safeParse({
          method: 'enableUserExecution',
          args: { ...authorization, ...injection },
        }).success,
      ).toBe(false);
    }
    expect(
      DesktopCallSchema.safeParse({
        method: 'workspace.run',
        args: { argv: ['node', '--version'] },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'cancelUserExecution',
        args: { ...reference, jobId: 'job-1' },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'cancelUserExecution', args: { jobId: 'job-1' } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reconcileUserExecution',
        args: { taskId: 'task-1', jobId: 'job-1' },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserExecution',
        args: { ...reference, expectedAuthorizationVersion: 3 },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'revokeUserExecution', args: reference }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserExecutions',
        args: { taskId: 'task-1', limit: 21 },
      }).success,
    ).toBe(false);
  });
  it('reads bounded execution log pages by job identity without exposing arbitrary artifacts or paths', () => {
    const args = {
      taskId: 'task-1',
      jobId: 'job-1',
      stream: 'stdout',
      offsetBytes: 0,
      maxBytes: 16384,
    };
    expect(DesktopCallSchema.safeParse({ method: 'getExecutionLog', args }).success).toBe(true);
    for (const injection of [
      { artifactHash: 'a'.repeat(64) },
      { path: 'C:/private.txt' },
      { offsetBytes: -1 },
      { maxBytes: 16385 },
      { stream: 'combined' },
    ])
      expect(
        DesktopCallSchema.safeParse({ method: 'getExecutionLog', args: { ...args, ...injection } })
          .success,
      ).toBe(false);
  });
  it('accepts only user-configured bounded model metadata without prompt or completion authority', () => {
    const rate = { numerator: 1000000, denominator: 1 };
    const args = {
      connectionId: 'connection-1',
      connectionRevision: 1,
      budgetMicroUsd: 1000000,
      maxOutputTokens: 100,
      priceProfile: {
        id: 'user-price-1',
        revision: 1,
        provider: 'openai',
        model: 'configured-model',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: rate,
          cachedInput: rate,
          output: rate,
          cacheWriteShort: rate,
          cacheWriteLong: rate,
        },
        fixedRequestMicroUsd: 0,
        inputTokenCeiling: 1000,
        outputTokenCeiling: 100,
        provenance: {
          kind: 'user-configured',
          reference: 'Offline test values, not a provider tariff',
        },
      },
    };
    expect(DesktopCallSchema.safeParse({ method: 'createModelTask', args }).success).toBe(true);
    const userArgs = {
      ...args,
      mode: 'research',
      goal: '根据已有材料建立可验证的研究计划。',
      hardConstraints: [{ id: 'constraint-1', text: '不编造来源。' }],
    };
    expect(DesktopCallSchema.safeParse({ method: 'createUserTask', args: userArgs }).success).toBe(
      true,
    );
    const { budgetMicroUsd: _budget, ...migrationConfiguration } = args;
    const migration = {
      ...migrationConfiguration,
      taskId: 'task-1',
      expectedRevision: 2,
      mode: 'general',
      reason: '保留任务目标和已有进度，切换为独立复核。',
    };
    expect(
      DesktopCallSchema.safeParse({ method: 'migrateUserTask', args: migration }).success,
    ).toBe(true);
    for (const extra of [
      { budgetMicroUsd: 2000000 },
      { title: 'Replacement task' },
      { goal: 'Replace the root' },
      { ownerEpoch: 99 },
      { allowedCapabilities: ['shell'] },
      { reason: '' },
      { connectionRevision: 0 },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'migrateUserTask',
          args: { ...migration, ...extra },
        }).success,
      ).toBe(false);
    const collaboration = {
      taskId: 'task-1',
      expectedRevision: 2,
      reviewer: migrationConfiguration,
      rounds: 1,
      reason: 'Explicitly permit this reviewer for the current task.',
    };
    expect(
      DesktopCallSchema.safeParse({ method: 'configureUserCollaboration', args: collaboration })
        .success,
    ).toBe(false);
    for (const extra of [
      { budgetMicroUsd: 999 },
      { phase: 'COMPLETE' },
      { allowedCapabilities: ['shell'] },
      { rounds: 9 },
      { rounds: 0 },
      { reason: '' },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'configureUserCollaboration',
          args: { ...collaboration, ...extra },
        }).success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'configureUserCollaboration',
        args: {
          ...collaboration,
          reviewer: { ...collaboration.reviewer, endpoint: 'https://injected.invalid' },
        },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'disableUserCollaboration',
        args: { taskId: 'task-1', expectedRevision: 3, reason: 'Stop collaboration.' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'disableUserCollaboration',
        args: { taskId: 'task-1', reason: 'Stop collaboration.' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserCollaborationStages',
        args: { taskId: 'task-1' },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserCollaborationStages',
        args: { taskId: 'task-1', planId: 'plan-1', afterOrdinal: 3, limit: 16, generation: 2 },
      }).success,
    ).toBe(true);
    for (const extra of [
      { limit: 33 },
      { limit: 0 },
      { afterOrdinal: -1 },
      { generation: 0 },
      { artifactHash: 'a'.repeat(64) },
      { rootPath: 'C:/' },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'getUserCollaborationStages',
          args: { taskId: 'task-1', ...extra },
        }).success,
      ).toBe(false);
    for (const authority of [
      { acceptancePolicy: 'automated-proof' },
      { status: 'ACCEPTED' },
      { tools: ['shell'] },
    ])
      expect(
        DesktopCallSchema.safeParse({
          method: 'createUserTask',
          args: { ...userArgs, ...authority },
        }).success,
      ).toBe(false);
    for (const extra of [
      { prompt: 'injected prompt' },
      { status: 'ACCEPTED' },
      { fetch: 'remote' },
    ]) {
      expect(
        DesktopCallSchema.safeParse({ method: 'createModelTask', args: { ...args, ...extra } })
          .success,
      ).toBe(false);
    }
    expect(
      DesktopCallSchema.safeParse({
        method: 'createModelTask',
        args: {
          ...args,
          priceProfile: {
            ...args.priceProfile,
            provenance: { kind: 'test-fixture', reference: 'fixture' },
          },
        },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'createModelTask',
        args: { ...args, maxOutputTokens: 101 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'getModelTaskPlan', args: '../secret' }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'reconcileModelTask', args: 'task-1' }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({ method: 'reconcileModelTask', args: '../secret' }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reconcileModelTask',
        args: { taskId: 'task-1', sendRequest: true },
      }).success,
    ).toBe(false);
  });
  it('parses money exactly and never turns unknown pricing into a free rate', () => {
    expect(usdToMicroUsd('0.000001')).toBe(1);
    expect(usdToMicroUsd('0.29')).toBe(290000);
    expect(usdToMicroUsd('0.0000001')).toBeNull();
    expect(usdPerMillionRate('0.0000001')).toEqual({ numerator: 1, denominator: 10 });
    expect(usdPerMillionRate('0')).toEqual({ numerator: 0, denominator: 1 });
    for (const value of ['', ' ', 'NaN', 'Infinity', '-1', '1e3', '0,5']) {
      expect(usdToMicroUsd(value)).toBeNull();
      expect(usdPerMillionRate(value)).toBeNull();
    }
  });
  it('keeps user messages, bounded runs, local reconciliation, and human review separate', () => {
    const ref = { taskId: 'user-task-1', expectedRevision: 3 };
    expect(
      DesktopCallSchema.safeParse({
        method: 'appendUserMessage',
        args: { ...ref, message: '补充一个来源' },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'appendUserMessage',
        args: { ...ref, message: '补充', start: true },
      }).success,
    ).toBe(false);
    for (const maxSteps of [1, 200])
      expect(
        DesktopCallSchema.safeParse({ method: 'startUserTask', args: { ...ref, maxSteps } })
          .success,
      ).toBe(true);
    for (const maxSteps of [0, 201, Infinity, 1.5])
      expect(
        DesktopCallSchema.safeParse({ method: 'startUserTask', args: { ...ref, maxSteps } })
          .success,
      ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'resumeUserTask',
        args: { ...ref, runId: 'run-1', maxSteps: 200 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'pauseUserTask', args: { ...ref, refund: true } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'reconcileUserTask', args: { taskId: ref.taskId } })
        .success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reconcileUserTask',
        args: { taskId: ref.taskId, sendRequest: true },
      }).success,
    ).toBe(false);
    const review = { ...ref, turnId: 'turn-1', artifactHash: 'b'.repeat(64), decision: 'APPROVE' };
    expect(DesktopCallSchema.safeParse({ method: 'reviewUserTask', args: review }).success).toBe(
      false,
    );
    expect(
      DesktopCallSchema.safeParse({ method: 'reviewUserTask', args: { ...review, status: 'PASS' } })
        .success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reviewUserTask',
        args: { ...review, decision: 'PASS' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserTask',
        args: { taskId: ref.taskId, limit: 21 },
      }).success,
    ).toBe(false);
  });
  it('requires native project selection and only exposes bounded snapshot grants', () => {
    expect(DesktopCallSchema.safeParse({ method: 'importProjectSnapshot' }).success).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'importProjectSnapshot',
        args: { rootPath: 'C:/Users' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getProjectSnapshot',
        args: { snapshotId: 'project-1', limit: 50 },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getProjectSnapshot',
        args: { snapshotId: 'project-1', limit: 51 },
      }).success,
    ).toBe(false);
    const binding = { taskId: 'task-1', expectedRevision: 2, snapshotId: 'project-1' };
    expect(DesktopCallSchema.safeParse({ method: 'bindUserProject', args: binding }).success).toBe(
      true,
    );
    expect(
      DesktopCallSchema.safeParse({
        method: 'bindUserProject',
        args: { ...binding, permissions: ['shell', 'write'] },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserProject',
        args: { taskId: 'task-1', expectedRevision: 2, expectedAuthorizationVersion: 3 },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserProject',
        args: { taskId: 'task-1', expectedRevision: 2 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'project.read', args: { path: 'C:/Users/secret.txt' } })
        .success,
    ).toBe(false);
  });
  it('keeps workspace actions versioned and exposes no renderer edit executor', () => {
    const ref = { taskId: 'task-1', expectedRevision: 3 };
    const review = {
      ...ref,
      workspaceId: 'workspace-1',
      revisionHash: 'a'.repeat(64),
      decision: 'APPROVE',
    };
    expect(DesktopCallSchema.safeParse({ method: 'enableUserWorkspace', args: ref }).success).toBe(
      true,
    );
    expect(
      DesktopCallSchema.safeParse({
        method: 'enableUserWorkspace',
        args: { ...ref, rootPath: 'C:/Users' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({ method: 'reviewUserWorkspace', args: review }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reviewUserWorkspace',
        args: { ...review, decision: 'PASS' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'reviewUserWorkspace',
        args: { ...review, revisionHash: undefined },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserWorkspace',
        args: { ...ref, workspaceId: 'workspace-1', expectedAuthorizationVersion: 2 },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'revokeUserWorkspace',
        args: { ...ref, workspaceId: 'workspace-1' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserWorkspace',
        args: { taskId: ref.taskId, limit: 51 },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserWorkspaceFile',
        args: {
          taskId: ref.taskId,
          revisionHash: 'a'.repeat(64),
          path: 'file.ts',
          side: 'HEAD',
          maxBytes: 16384,
        },
      }).success,
    ).toBe(true);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserWorkspaceFile',
        args: { taskId: ref.taskId, revisionHash: 'a'.repeat(64), path: '../escape', side: 'HEAD' },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'getUserWorkspaceFile',
        args: {
          taskId: ref.taskId,
          revisionHash: 'a'.repeat(64),
          path: 'file.ts',
          side: 'HEAD',
          maxBytes: 16385,
        },
      }).success,
    ).toBe(false);
    expect(
      DesktopCallSchema.safeParse({
        method: 'workspace.edit',
        args: { path: '../escape', content: 'x' },
      }).success,
    ).toBe(false);
  });
  it('never labels a new paid version as local reconciliation because of historical success', () => {
    const modelView = (status: string, inputVersion: number, contractVersion: number) =>
      ({
        task: {
          modelBinding: { provider: 'openai' },
          inputVersion: 2,
          contractVersion: 3,
          status: 'READY',
        },
        operations: [{ capability: 'model.generate', status, inputVersion, contractVersion }],
      }) as unknown as TaskView;
    expect(canReconcileModel(modelView('SUCCEEDED', 1, 3))).toBe(false);
    expect(canReconcileModel(modelView('FAILED', 2, 2))).toBe(false);
    expect(canReconcileModel(modelView('SUCCEEDED', 2, 3))).toBe(true);
    expect(canReconcileModel(modelView('FAILED', 2, 3))).toBe(true);
    expect(canReconcileModel(modelView('DISPATCHED', 1, 1))).toBe(true);
    expect(canReconcileModel(modelView('UNKNOWN', 1, 1))).toBe(true);
    expect(canReconcileModel(modelView('ADMITTED', 2, 3))).toBe(false);
  });
  it('labels exhausted-quota resume as local only when no admitted model call remains', () => {
    const task = (allocated: number, pending: string) =>
      ({
        run: { maxSteps: 1, stepsAllocated: allocated },
        view: { operations: pending ? [{ capability: 'model.generate', status: pending }] : [] },
      }) as unknown as Pick<UserTaskView, 'run' | 'view'>;
    expect(canResumeLocalProject(task(1, ''))).toBe(true);
    expect(canResumeLocalProject(task(0, ''))).toBe(false);
    expect(canResumeLocalProject(task(1, 'ADMITTED'))).toBe(false);
    expect(canResumeLocalProject(task(1, 'SUCCEEDED'))).toBe(true);
    expect(canResumeLocalProject({ ...task(1, ''), run: null })).toBe(false);
  });
});
