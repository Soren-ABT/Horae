// Renderer-only test host. It uses the real production bundle and isolated
// preload, but every IPC result below is a named offline UI fixture.
const { app, BrowserWindow, ipcMain } = require('electron');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHash } = require('node:crypto');
const initial = JSON.parse(readFileSync(process.env.HORAE_RENDERER_FIXTURE, 'utf8'));
const bundle = resolve(process.env.HORAE_RENDERER_FIXTURE_BUNDLE ?? 'apps/desktop/out');
app.setPath('userData', process.env.HORAE_ELECTRON_USER_DATA);
const state = {
  ...initial,
  calls: [],
  receipts: [],
  queueOrder: [],
  hangSubmit: false,
  holdReceiptReads: false,
  holdInboxReads: false,
  staleOnNextStop: false,
};
globalThis.horaeInputFixture = state;
const never = () => new Promise(() => {});
let window;
const changed = () => window.webContents.send('horae:changed');
const pendingMessages = () => {
  const pending = state.receipts.filter((item) => item.status === 'QUEUED');
  const order = [...state.queueOrder, ...pending.map((item) => item.submissionId)];
  return pending
    .sort((a, b) => order.indexOf(a.submissionId) - order.indexOf(b.submissionId))
    .map(({ submissionId, sequence, messageExcerpt, messageTruncated, attachments }) => ({
      submissionId,
      sequence,
      messageExcerpt,
      messageTruncated,
      ...(attachments?.length ? { attachmentCount: attachments.length } : {}),
    }));
};
const navigation = () => ({
  projects: [],
  presets: [],
  preferences: { revision: 1, defaultPresetId: null },
  conversations: [
    {
      taskId: state.task.view.task.id,
      revision: 1,
      title: state.task.view.task.title,
      pinned: false,
      archived: false,
      projectId: null,
      presetId: null,
      presetRevision: null,
      createdAt: state.task.view.task.createdAt,
      updatedAt: state.task.view.task.updatedAt,
    },
  ],
});
const route = async (call) => {
  state.calls.push(call);
  const { method, args } = call;
  if (method === 'copyText') return;
  if (method === 'getSnapshot') return { ...state.snapshot, tasks: [state.task.view] };
  if (method === 'readDesktop') {
    const { tasks: _tasks, ...bootstrap } = state.snapshot;
    const directory = navigation();
    const conversations = directory.conversations.filter(
      (item) => item.archived === (args.archived ?? false),
    );
    const offset = args.cursor?.offset ?? 0;
    const limit = args.limit ?? 20;
    const rows = conversations.slice(offset, offset + limit);
    const selected = args.taskId === state.task.view.task.id;
    const configurationHash = 'f'.repeat(64);
    return {
      bootstrap,
      configurationHash,
      navigation:
        args.knownConfigurationHash === configurationHash
          ? { ...directory, conversations: rows, projects: null, presets: null, preferences: null }
          : { ...directory, conversations: rows },
      selectedConversation: selected ? directory.conversations[0] : null,
      view: selected ? state.task.view : null,
      taskStatuses: Object.fromEntries(
        rows.map((item) => [item.taskId, state.task.view.task.status]),
      ),
      total: conversations.length,
      nextCursor:
        conversations.length > offset + limit
          ? { catalogHash: 'a'.repeat(64), offset: offset + limit }
          : null,
      eventCursor: 0,
      completions: [],
    };
  }
  if (method === 'listConnections') return state.connections;
  if (method === 'paperCardHeaders')
    return (state.paperCards ?? [])
      .filter((c) => c.taskId === args.taskId && args.turnIds.includes(c.turnId))
      .map((c) => {
        const groups = new Map();
        for (const r of Object.values(c.receipts))
          groups.set(r.label, (groups.get(r.label) ?? 0) + 1);
        return {
          id: c.id,
          taskId: c.taskId,
          turnId: c.turnId,
          source: c.source,
          query: c.query,
          collections: [...groups],
        };
      });
  if (method === 'paperCards')
    return (state.paperCards ?? []).filter(
      (card) =>
        card.taskId === args.taskId &&
        (!args.searchId || args.searchId === card.id) &&
        (!args.turnIds || args.turnIds.includes(card.turnId)),
    );
  if (method === 'checkPaper') {
    const card = state.paperCards.find((c) => c.taskId === args.taskId && c.id === args.searchId);
    const paper = card.papers[args.ordinal - 1];
    const check = {
      checkedAt: new Date().toISOString(),
      terms: ['循环计算'],
      inTitle: [],
      inAbstract: ['循环计算'],
      sources: [
        {
          source: 'arXiv',
          status: 'original',
          reason: '原始检索记录',
          title: paper.title,
          url: paper.url,
        },
        {
          source: 'DataCite',
          status: 'same',
          reason: 'arXiv 编号一致',
          title: paper.title,
          url: paper.url,
        },
      ],
    };
    card.checks = { ...card.checks, [args.ordinal]: check };
    return check;
  }
  if (method === 'savePaper') {
    const card = state.paperCards.find(
      (card) => card.taskId === args.taskId && card.id === args.searchId,
    );
    const paper = card.papers[args.ordinal - 1];
    const receipt = {
      label: '研究项目 / 参考文献',
      metadata: {
        collectionId: 'papers-' + '1'.repeat(20) + '-' + '2'.repeat(24),
        documentId: 'a'.repeat(64),
        generationHash: 'b'.repeat(64),
      },
      pdf: null,
      pdfState: 'missing',
      pdfRequestId: 'fixture-pdf',
    };
    card.receipts[paper.id] = receipt;
    state.paperDocument = {
      id: receipt.metadata.documentId,
      path: paper.title + '.md',
      title: paper.title,
      artifactHash: 'c'.repeat(64),
      size: 70,
      mediaType: 'text/markdown',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
      collectionId: receipt.metadata.collectionId,
      collectionLabel: receipt.label,
      generationHash: receipt.metadata.generationHash,
      importedAt: card.createdAt,
    };
    changed();
    return receipt;
  }
  if (method === 'readAssistantPreview') {
    if (args.release) return null;
    const cursor = args.afterSequence ?? 0;
    if (!state.previewChunks || state.previewChunks.length <= cursor)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const chunks = state.previewChunks;
    if (!chunks || chunks.length <= cursor) return null;
    return {
      operationId: 'fixture-preview',
      fromSequence: cursor,
      nextSequence: chunks.length,
      text: chunks.slice(cursor).join(''),
      reset: !args.operationId,
      truncated: false,
    };
  }
  if (method === 'listNavigation') return navigation();
  if (method === 'listModelResources' || method === 'initializeModelResources')
    return {
      version: 2,
      revision: 0,
      connections: [],
      models: [],
      pools: [],
      preferences: {
        revision: 0,
        strategy: 'SINGLE',
        executorPool: 'LARGE_EXECUTOR',
        pinnedModelEntryId: null,
        extraReview: false,
        reviewRounds: 1,
        autoReasoning: false,
        contextManagement: false,
        limits: { maxCalls: 100, maxSteps: 40, maxActive: 2, maxScopes: 8, maxTurnsPerScope: 16 },
        workspaceEdits: false,
        approvalMode: 'ASK',
      },
    };
  if (method === 'getTaskModelResources') return null;
  if (method === 'getUserCluster')
    return {
      taskId: state.task.view.task.id,
      plan: null,
      scopes: [],
      totalScopes: 0,
      hasMore: false,
      messages: [],
    };

  if (method === 'getUserTask') {
    const all = state.task.messages;
    const limit = args.limit ?? 20;
    const messages = args.latest
      ? all.slice(-limit)
      : args.beforeSequence !== undefined
        ? all.filter((item) => item.sequence < args.beforeSequence).slice(-limit)
        : all.filter((item) => item.sequence > (args.afterSequence ?? 0)).slice(0, limit);
    const first = messages[0]?.sequence ?? 0;
    const last = messages.at(-1)?.sequence ?? 0;
    const atStart = first === all[0]?.sequence;
    return {
      ...state.task,
      messages,
      nextSequence: last,
      hasMore: last < all.at(-1)?.sequence,
      messagePage: {
        afterSequence: Math.max(0, first - 1),
        atStart,
        hasEarlier: !atStart,
        latest: !!args.latest,
      },
    };
  }
  if (method === 'listActivity') {
    if (state.holdLatestActivity && !args.turnIds && args.limit === 1)
      await new Promise((resolve) => {
        state.releaseLatestActivity = resolve;
      });
    const entries = state.activity.entries.filter(
      (entry) => !args.turnIds || args.turnIds.includes(entry.turnId),
    );
    return { ...state.activity, total: entries.length, entries: entries.slice(0, args.limit) };
  }
  if (method === 'listUserReasoning') return state.reasoning;
  if (method === 'getUserReasoningHistory') return state.reasoningHistory;
  if (method === 'getUserReasoningPolicy') return state.reasoningPolicy;
  if (method === 'getUserReasoningTriggers') return state.reasoningTriggers;
  if (method === 'getUserJobs') return state.jobs;
  if (method === 'getUserNetwork') return state.network;
  if (method === 'getEvents') return [];
  if (method === 'getUserExecutions') return state.executions;
  if (method === 'getExecutionEnvironment')
    throw new Error('Offline renderer fixture: no execution environment');
  if (method === 'listKnowledgeCollections') {
    const doc = state.paperDocument;
    const collections = doc
      ? [
          {
            id: doc.collectionId,
            label: doc.collectionLabel,
            generationHash: doc.generationHash,
            documentCount: 1,
            createdAt: doc.importedAt,
          },
        ]
      : [];
    return { collections, total: collections.length, offset: 0, nextOffset: null };
  }
  if (method === 'queryKnowledgeLibrary') {
    const doc = state.paperDocument;
    const items = doc && (!args.folder || args.folder === 'papers-' + '1'.repeat(20)) ? [doc] : [];
    return {
      items,
      total: items.length,
      catalogHash: (items.length ? 'b' : 'a').repeat(64),
      nextCursor: null,
      searchScope: 'all-registered-document-names-and-sources',
    };
  }
  if (method === 'getUserInbox')
    return {
      items: state.holdInboxReads ? [] : state.receipts,
      total: state.holdInboxReads ? 0 : state.receipts.length,
      revision: state.task.view.task.revision,
      pending: state.holdInboxReads ? [] : pendingMessages(),
      hasMore: false,
      nextAfterSequence: null,
    };
  if (method === 'getUserSubmission') {
    if (state.holdReceiptReads) return null;
    const receipt = state.receipts.find((item) => item.submissionId === args.submissionId);
    return receipt ? { receipt, view: state.task.view } : null;
  }
  if (method === 'getArtifact' || method === 'importProjectSnapshot') return never();
  if (method === 'submitUserMessage') {
    let receipt = state.receipts.find((item) => item.submissionId === args.submissionId);
    if (!receipt) {
      receipt = {
        attachments: args.attachments,
        submissionId: args.submissionId,
        taskId: args.taskId,
        sequence: state.receipts.length + 1,
        predecessorId: null,
        enqueuedAt: new Date().toISOString(),
        intent: args.intent,
        status: 'QUEUED',
        reason: null,
        messageArtifactHash: createHash('sha256').update(args.message).digest('hex'),
        messageExcerpt: Array.from(args.message).slice(0, 512).join(''),
        messageTruncated: Array.from(args.message).length > 512,
        runPolicy: args.runPolicy ?? null,
        admitted: {
          inputVersion: args.expectedInputVersion,
          contractVersion: args.expectedContractVersion,
          authorizationVersion: args.expectedAuthorizationVersion,
          ownerEpoch: args.expectedOwnerEpoch,
          runId: args.expectedRunId,
        },
        applied: null,
      };
      state.receipts.push(receipt);
    }
    if (state.hangSubmit) return never();
    return { receipt, view: state.task.view };
  }
  if (method === 'editUserInboxQueue') {
    const pending = pendingMessages().map((item) => item.submissionId);
    if (JSON.stringify(pending) !== JSON.stringify(args.expectedOrder))
      throw new Error('INBOX_QUEUE_CHANGED');
    if (args.action.kind === 'REORDER') {
      state.queueOrder = args.action.order;
    } else {
      const receipt = state.receipts.find((item) => item.submissionId === args.action.submissionId);
      receipt.status = 'REJECTED';
      receipt.reason = 'USER_REMOVED_FROM_QUEUE';
    }
    state.task.view.task.revision++;
    changed();
    return { revision: state.task.view.task.revision, pending: pendingMessages() };
  }
  if (method === 'stopUserTask') {
    if (state.staleOnNextStop) {
      state.staleOnNextStop = false;
      state.task.run.id = 'successor-run';
      state.task.state.runId = 'successor-run';
      state.task.view.task.ownerEpoch++;
    }
    if (
      args.expectedRunId !== state.task.run?.id ||
      args.expectedOwnerEpoch !== state.task.view.task.ownerEpoch
    )
      throw new Error('STALE_STOP_TARGET');
    state.task.run.state = args.action === 'PAUSE' ? 'PAUSED' : 'STOPPED';
    state.task.allowedActions.pause = false;
    if (args.action === 'CANCEL') state.task.view.task.status = 'CANCELLED';
    state.task.view.task.revision++;
    changed();
    return state.task.view;
  }
  throw new Error('Unexpected renderer fixture call: ' + method);
};
// The production preload unwraps the { ok, data } envelope and throws on failure,
// so a fixture that answers with raw values makes every window.horae.* call
// reject and the whole renderer renders empty. Enveloping here keeps the host
// faithful to the real main process instead of trading on a shape it no longer
// produces.
ipcMain.handle('horae:invoke', async (_event, call) => {
  try {
    return { ok: true, data: await route(call) };
  } catch (error) {
    return {
      ok: false,
      error: { code: 'FIXTURE_ERROR', message: String(error?.message ?? error) },
    };
  }
});
app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false,
    width: 1440,
    height: 1000,
    webPreferences: {
      // Hidden windows may composite as slowly as one frame per second on
      // Windows. Give drag gestures a real rendering clock, just like paper previews.
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: resolve(bundle, 'preload/index.cjs'),
    },
  });
  await window.loadFile(resolve(bundle, 'renderer/index.html'));
});
app.on('window-all-closed', () => app.quit());
