import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { createHash, randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelClient as ActorClient, TaskView } from '../packages/kernel/src/index.js';
import type { DesktopService as DesktopServiceType } from '../packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  KnowledgeToolResultSchema,
  type KnowledgeDocument,
} from '../packages/contracts/src/knowledge.js';
import type { KnowledgeCollectionPage } from '../packages/contracts/src/user-knowledge.js';
import type {
  KnowledgeDocumentTextPage,
  KnowledgePdfImport,
  KnowledgePdfPage,
} from '../packages/contracts/src/pdf-api.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import {
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchDraft,
  type ResearchDossierRef,
  type UserResearchView,
} from '../packages/contracts/src/research.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const actorRuntimeUrl = new URL('../dist/packages/kernel/src/index.js', import.meta.url).href;
const { KernelClient } = (await import(actorRuntimeUrl)) as { KernelClient: typeof ActorClient };
const serviceRuntimeUrl = new URL('../dist/packages/control/src/service.js', import.meta.url).href;
const { DesktopService } = (await import(serviceRuntimeUrl)) as {
  DesktopService: typeof DesktopServiceType;
};
const fixtures: Array<{ directory: string; client: ActorClient; service: DesktopServiceType }> = [];
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
afterEach(async () => {
  for (const { directory, client, service } of fixtures.splice(0)) {
    try {
      await service.drain();
      await service.stopActive();
    } finally {
      await client.close();
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-pdf-research-integration-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120000);

/** Actual, self-contained three-page PDF: printed labels iv/42/43; last page contains only an image. */
function actualPdf(): Buffer {
  const stream = (data: Buffer | string, dictionary = '') => {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'ascii') : data;
    return Buffer.concat([
      Buffer.from(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`),
      bytes,
      Buffer.from('\nendstream'),
    ]);
  };
  const text = (lines: string[]) =>
    'BT /F1 12 Tf 72 720 Td ' +
    lines.map((line, index) => (index ? '0 -24 Td ' : '') + `(${line}) Tj`).join('\n') +
    '\nET';
  const objects: Array<string | Buffer> = [
    '<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r /St 4 >> 1 << /S /D /St 42 >>] >> >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    stream(
      text([
        'Overview on the first physical page.',
        'A heading saying Page 900 is ordinary source text.',
        'Printed page iv',
      ]),
    ),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R >>',
    stream(
      text([
        'evidence-target: a frozen source observation.',
        'No experiment or scientific entailment is established.',
        'Printed page 42',
      ]),
    ),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 10 0 R >> >> /Contents 9 0 R >>',
    stream('q 100 0 0 100 72 500 cm /Im0 Do Q'),
    stream(
      Buffer.from([33, 66, 99]),
      '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8',
    ),
  ];
  const pieces = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'binary')],
    offsets = [0];
  let length = pieces[0]!.length;
  for (const [index, body] of objects.entries()) {
    offsets.push(length);
    const value = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      typeof body === 'string' ? Buffer.from(body) : body,
      Buffer.from('\nendobj\n'),
    ]);
    pieces.push(value);
    length += value.length;
  }
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('');
  pieces.push(
    Buffer.from(
      xref +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(pieces);
}
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    async unprotectSecret(value) {
      const bytes = Buffer.from(value),
        decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}
function reply(value: unknown): Response {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: canonicalJson(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline',
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
type Observation = {
  requestId: string;
  name: string;
  receiptArtifactHash?: string;
  resultArtifactHash: string;
  snapshotId: string;
  manifestHash: string;
  knowledge?: { collectionId: string; generationHash: string; catalogHash: string };
  content: string;
  currentVersion: boolean;
};
type Packet = {
  rootAuthority: { taskId?: string; goal: string };
  researchAccess: { taskId: string; policyRevision: number };
  projectToolObservations: Observation[];
};
function packet(init?: RequestInit): Packet {
  const body = JSON.parse(String(init!.body)) as { input: string };
  return JSON.parse(
    body.input.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
  ) as Packet;
}
const proposal = (kind: 'tool' | 'candidate', message: string, extra: object) => ({
  version: 1,
  kind,
  message,
  frontier: { summary: message, nextSteps: [], unresolved: [] },
  ...extra,
});
const findObservation = (p: Packet, name: string) => {
  const observed = p.projectToolObservations.findLast((item) => item.name === name);
  expect(observed).toBeDefined();
  expect(observed!.currentVersion).toBe(true);
  return observed!;
};
function visibleDossier(p: Packet): ResearchDossierRef {
  const result = ResearchToolResultSchema.parse(
    JSON.parse(findObservation(p, 'research.propose').content),
  );
  if (result.payload.kind !== 'dossier') throw new Error('MODEL_VISIBLE_DOSSIER_REQUIRED');
  return result.payload.dossier;
}
function visibleDraft(p: Packet, mode: 'good' | 'separator' | 'wrong-derived'): ResearchDraft {
  // No actor/store query is permitted in this driver: every citation identity
  // must actually have reached the official SDK's serialized HTTP request.
  const observed = findObservation(p, 'knowledge.read');
  expect(observed.receiptArtifactHash).toMatch(/^[a-f0-9]{64}$/);
  const result = KnowledgeToolResultSchema.parse(JSON.parse(observed.content));
  if (result.payload.kind !== 'read') throw new Error('MODEL_VISIBLE_KNOWLEDGE_READ_REQUIRED');
  const payload = result.payload,
    target = payload.pdfSpans!.find((span) => span.pageIndex === 1)!;
  expect(target).toBeDefined();
  expect(payload.origin).toMatchObject({
    pageCount: 3,
    coverage: { extractedPages: 2, noTextPages: 1, complete: false },
  });
  expect(observed.knowledge).toMatchObject({
    collectionId: result.collectionId,
    generationHash: result.generationHash,
  });
  expect(result.sourceRefs[0]).toMatchObject({
    artifactHash: payload.artifactHash,
    pdfSpans: payload.pdfSpans,
  });
  const first = payload.pdfSpans![0]!;
  const offsetBytes = mode === 'separator' ? first.endBytes : target.startBytes;
  const bytesLength =
    mode === 'separator' ? target.startBytes - first.endBytes : target.endBytes - target.startBytes;
  const quote = Buffer.from(payload.content, 'utf8').subarray(
    offsetBytes - payload.offsetBytes,
    offsetBytes - payload.offsetBytes + bytesLength,
  );
  return {
    title: 'Frozen PDF observation with explicit limits',
    claims: [
      {
        id: 'literature',
        revision: 1,
        text: 'The frozen physical source page contains evidence-target; this relation remains user-reviewable.',
        type: 'LITERATURE',
        scope: 'The declared source only; no scientific experiment or semantic proof is claimed.',
        assumptions: [],
        dependsOn: [],
        required: true,
      },
    ],
    sources: [
      {
        id: 'pdf-quote',
        kind: 'KNOWLEDGE',
        toolRequestId: observed.requestId,
        toolReceiptArtifactHash: observed.receiptArtifactHash!,
        toolResultArtifactHash: observed.resultArtifactHash,
        artifactHash: mode === 'wrong-derived' ? observed.resultArtifactHash : payload.artifactHash,
        offsetBytes,
        bytesLength,
        quoteHash: sha(quote),
        knowledge: {
          collectionId: result.collectionId,
          generationHash: result.generationHash,
          documentId: payload.documentId,
        },
      },
    ],
    analyses: [],
    links: [
      {
        id: 'declared-link',
        claimId: 'literature',
        evidence: { kind: 'SOURCE', sourceId: 'pdf-quote' },
        relation: 'SUPPORTS',
        rationale:
          'Declared interpretation only; automatic checking covers provenance, not entailment.',
      },
    ],
    unresolved: [],
  };
}
function modelInput() {
  const zero = { numerator: 0, denominator: 1 };
  return {
    connectionId: 'offline',
    connectionRevision: 1,
    mode: 'research',
    goal: 'Read frozen PDF evidence and deliver an honestly limited research report.',
    budgetMicroUsd: 1000,
    maxOutputTokens: 1500,
    priceProfile: {
      id: 'offline-price',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1500,
      provenance: {
        kind: 'user-configured',
        reference:
          'Official SDK with local injected HTTP responses; no paid API or empirical scientific effect.',
      },
    },
  };
}
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'horae-pdf-research-integration-')),
    directory = join(root, 'data'),
    client = await KernelClient.open(directory);
  let driver = async (_p: Packet): Promise<Response> => {
    throw new Error('UNEXPECTED_MODEL_REQUEST');
  };
  const driverErrors: string[] = [],
    packets: Packet[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    try {
      const p = packet(init);
      packets.push(p);
      return await driver(p);
    } catch (error) {
      driverErrors.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
  });
  const service = new DesktopService(client, directory, () => {}, protector(), true, {
    modelFetch: fetch,
    modelRequestTimeoutMs: 5000,
  });
  fixtures.push({ directory: root, client, service });
  const path = join(root, 'evidence.pdf'),
    original = actualPdf();
  writeFileSync(path, original);
  const requestId = randomUUID();
  const initial = (await service.handle('desktop.importKnowledgePdfs', {
    requestId,
    filePaths: [path],
    label: 'Actual PDF evidence',
  })) as KnowledgePdfImport;
  expect(initial.state).toBe('CAPTURING');
  expect(fetch).not.toHaveBeenCalled();
  await service.drain();
  const job = (await service.handle('desktop.getKnowledgePdfImport', {
    requestId,
  })) as KnowledgePdfImport;
  expect(job.state, canonicalJson(job)).toBe('READY');
  expect(job.collection).not.toBeNull();
  expect(job.sources[0]).toMatchObject({
    state: 'PARSED',
    originalHash: sha(original),
    originalSize: original.length,
  });
  expect(await client.list()).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  const collection = (await service.handle('desktop.knowledgeCollection', {
    collectionId: job.collection!.id,
    generationHash: job.collection!.generationHash,
  })) as KnowledgeCollectionPage;
  expect(collection.documents).toHaveLength(1);
  const document = collection.documents[0]!;
  expect(document).toMatchObject({
    mediaType: 'application/pdf',
    origin: {
      originalHash: sha(original),
      originalSize: original.length,
      pageCount: 3,
      coverage: { extractedPages: 2, noTextPages: 1, complete: false },
    },
  });
  if (document.mediaType !== 'application/pdf') throw new Error('ACTUAL_PDF_DOCUMENT_REQUIRED');
  await service.handle('desktop.saveConnection', {
    id: 'offline',
    label: 'Offline official SDK',
    provider: 'openai',
    model: 'offline',
    apiKey: 'OFFLINE-FAKE-NOT-A-REAL-KEY',
  });
  const created = (await seedHistoricalTask(client, modelInput())) as TaskView,
    taskId = created.task.id;
  const state = () => service.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
  const research = () =>
    service.handle('desktop.getUserResearch', { taskId }) as Promise<UserResearchView>;
  const identity = {
    collectionId: job.collection!.id,
    generationHash: job.collection!.generationHash,
    documentId: document.id,
  };
  await expect(
    service.handle('desktop.getKnowledgeDocumentTextPage', {
      ...identity,
      scope: {
        kind: 'TASK',
        taskId,
        expectedAuthorizationVersion: created.task.authorizationVersion,
      },
    }),
  ).rejects.toBeDefined();
  expect((await state()).run).toBeNull();
  expect((await state()).view.budget.spent).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  await service.handle('desktop.bindUserKnowledge', {
    taskId,
    expectedRevision: (await state()).view.task.revision,
    collectionId: identity.collectionId,
    generationHash: identity.generationHash,
  });
  await service.handle('desktop.enableUserResearch', {
    taskId,
    expectedRevision: (await state()).view.task.revision,
    reason: 'Explicit PDF provenance review with scientific limitations.',
  });
  const pipeline = async (mode: 'good' | 'separator' | 'wrong-derived' = 'good') => {
    let calls = 0;
    driver = async (p) => {
      calls++;
      expect(p.researchAccess).toMatchObject({ taskId, policyRevision: 1 });
      const tool = (name: string, args: unknown) =>
        reply(proposal('tool', `Step ${calls}: ${name}`, { tool: { name, arguments: args } }));
      if (calls === 1) return tool('knowledge.search', { query: 'evidence-target', limit: 1 });
      if (calls === 2) {
        const search = KnowledgeToolResultSchema.parse(
          JSON.parse(findObservation(p, 'knowledge.search').content),
        );
        if (search.payload.kind !== 'search' || !search.payload.hits.length)
          throw new Error('MODEL_VISIBLE_DOCUMENT_ID_REQUIRED');
        return tool('knowledge.read', {
          documentId: search.payload.hits[0]!.documentId,
          offsetBytes: 0,
          maxBytes: 4096,
        });
      }
      if (calls === 3)
        return tool('research.propose', {
          expectedPolicyRevision: p.researchAccess.policyRevision,
          dossierId: 'pdf-dossier',
          expectedDossierRevision: 0,
          draft: visibleDraft(p, mode),
        });
      if (calls === 4)
        return tool('research.check', {
          expectedPolicyRevision: p.researchAccess.policyRevision,
          dossier: visibleDossier(p),
        });
      if (calls === 5) {
        const checked = ResearchToolResultSchema.parse(
          JSON.parse(findObservation(p, 'research.check').content),
        );
        if (checked.payload.kind !== 'check') throw new Error('MODEL_VISIBLE_CHECK_REQUIRED');
        return reply(
          proposal(
            'candidate',
            'A limited frozen-source report requiring explicit independent human acceptance.',
            { researchDossierRef: checked.payload.dossier },
          ),
        );
      }
      throw new Error('UNEXPECTED_EXTRA_SDK_CALL');
    };
    await service.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: (await state()).view.task.revision,
      maxSteps: 8,
    });
    await service.drain();
    expect(driverErrors).toEqual([]);
    expect(calls).toBe(5);
    expect(fetch).toHaveBeenCalledTimes(5);
    const current = await state();
    // A candidate is delivered at once: the turn ends in READY with no retained
    // review candidate, and the immutable version index keeps its identity.
    expect(current.state.candidate).toBeNull();
    expect(current.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(current.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(current.reviews).toEqual([]);
    expect(current.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(current.candidatePortfolio!.candidates.at(-1)!.candidate.taskId).toBe(taskId);
    expect(current.view.budget).toMatchObject({ spent: 50, reserved: 0, unknown: 0 });
    return current;
  };
  return {
    directory,
    client,
    service,
    path,
    original,
    requestId,
    job,
    document,
    identity,
    taskId,
    state,
    research,
    pipeline,
    fetch,
    packets,
  };
}
const refOf = (view: UserResearchView): ResearchDossierRef => ({
  id: view.dossier!.id,
  revision: view.dossier!.revision,
  artifactHash: view.dossier!.artifactHash,
});
const ackOf = (view: UserResearchView) => ({
  policyRevision: view.policy!.revision,
  dossier: refOf(view),
  checkId: view.check!.id,
  acknowledgedUnknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
  acknowledgedUnresolvedIds: [],
  acknowledgedHypothesisIds: [],
});
/**
 * The delivered candidate is no longer reviewable from the chat: state.candidate
 * stays null, so even the exact indexed version cannot be accepted or waived.
 */
async function attemptReview(
  e: Awaited<ReturnType<typeof setup>>,
  acknowledgment?: ReturnType<typeof ackOf>,
) {
  const current = await e.state(),
    candidate = current.candidatePortfolio!.candidates.at(-1)!.candidate;
  return e.service.handle('desktop.reviewUserTask', {
    taskId: e.taskId,
    expectedRevision: current.view.task.revision,
    turnId: candidate.turnId,
    artifactHash: candidate.artifactHash,
    decision: 'APPROVE',
    ...(acknowledgment ? { researchAcknowledgment: acknowledgment } : {}),
  }) as Promise<TaskView>;
}

describe('actual PDF ingestion through MCP, official offline SDK and Metis acceptance', () => {
  it('freezes actual originals, records page coverage, reads actual model-visible identities and delivers without a human review gate', async () => {
    const e = await setup(),
      current = await e.pipeline(),
      research = await e.research();
    expect(research.check).toMatchObject({
      deliveryEligible: true,
      usage: { pdfOriginalBytes: e.original.length, pdfOriginalReads: 1 },
    });
    expect(research.check!.unknownCoverage).toEqual(RESEARCH_UNKNOWN_COVERAGE);
    const source = research.check!.items.find((item) => item.targetKind === 'SOURCE')!;
    expect(source).toMatchObject({
      status: 'PASS',
      coverage: 'SOURCE_BYTES_AND_REGISTRATION',
      observed: {
        pdf: {
          originalHash: sha(e.original),
          extractionHash: e.document.origin.extractionHash,
          pageCount: 3,
          spans: [{ pageIndex: 1 }],
        },
      },
    });
    expect(source.observed).not.toHaveProperty('text');
    const taskScope = {
      kind: 'TASK',
      taskId: e.taskId,
      expectedAuthorizationVersion: current.view.task.authorizationVersion,
    };
    const before = {
      task: current.view.task,
      budget: current.view.budget,
      toolBudget: current.toolBudget,
      run: current.run,
      operations: current.view.operations,
      grants: current.knowledgeGrant,
      reviews: current.reviews,
    };
    const page = (await e.service.handle('desktop.getKnowledgePdfPage', {
      ...e.identity,
      scope: taskScope,
      pageIndex: 1,
    })) as KnowledgePdfPage;
    expect(page).toMatchObject({
      originalHash: sha(e.original),
      extractionHash: e.document.origin.extractionHash,
      pageIndex: 1,
      pageLabel: '42',
      extractionStatus: 'EXTRACTED',
      assurance: 'frozen-pdf-page-render-not-semantic-verification',
    });
    expect(page.image.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    const emptyPage = (await e.service.handle('desktop.getKnowledgePdfPage', {
      ...e.identity,
      scope: taskScope,
      pageIndex: 2,
    })) as KnowledgePdfPage;
    expect(emptyPage).toMatchObject({
      extractionStatus: 'NO_TEXT',
      textRange: { textArtifactHash: null },
    });
    const text = (await e.service.handle('desktop.getKnowledgeDocumentTextPage', {
      ...e.identity,
      scope: taskScope,
      pageIndex: 2,
      offsetBytes: emptyPage.textRange.startBytes,
    })) as KnowledgeDocumentTextPage;
    expect(text).toMatchObject({ content: '', bytesRead: 0, nextOffsetBytes: null, pdfSpans: [] });
    const afterRead = await e.state();
    expect({
      task: afterRead.view.task,
      budget: afterRead.view.budget,
      toolBudget: afterRead.toolBudget,
      run: afterRead.run,
      operations: afterRead.view.operations,
      grants: afterRead.knowledgeGrant,
      reviews: afterRead.reviews,
    }).toEqual(before);
    let exactScans = 0;
    expect(current.totalTools).toBe(4);
    expect(current.toolRequests).toHaveLength(4);
    expect(current.toolBudget).toMatchObject({
      callsAllocated: 4,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    for (const request of current.toolRequests) {
      expect(request).toMatchObject({ state: 'SUCCEEDED', resultStatus: 'OK' });
      const artifact = await e.client.request<{ content: string }>(
        'artifact.read',
        request.resultArtifactHash,
      );
      const result = request.call.name.startsWith('knowledge.')
        ? KnowledgeToolResultSchema.parse(JSON.parse(artifact.content))
        : ResearchToolResultSchema.parse(JSON.parse(artifact.content));
      exactScans +=
        result.scannedBytes + ('pdfOriginalBytes' in result ? (result.pdfOriginalBytes ?? 0) : 0);
    }
    expect(current.toolBudget.scannedBytesUsed).toBe(exactScans);
    expect(exactScans).toBeGreaterThan(e.original.length);
    await expect(attemptReview(e, ackOf(research))).rejects.toMatchObject({
      code: 'STALE_INPUT',
    });
    const delivered = await e.state();
    expect(delivered.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(delivered.state.candidate).toBeNull();
    expect(delivered.reviews).toEqual([]);
    // A delivery-eligible check is still not an acceptance and is never acknowledged.
    expect(await e.research()).toMatchObject({
      deliveryCandidate: null,
      allowedActions: { acknowledge: false },
    });
    expect(delivered.view.budget).toMatchObject({ spent: 50, reserved: 0, unknown: 0 });
    expect(e.fetch).toHaveBeenCalledTimes(5);
    writeFileSync(e.path, Buffer.from('Changed live PDF after immutable capture'));
    const replay = (await e.service.handle('desktop.importKnowledgePdfs', {
      requestId: e.requestId,
      filePaths: [e.path],
      label: 'Actual PDF evidence',
    })) as KnowledgePdfImport;
    expect(replay.collection).toEqual(e.job.collection);
    expect(replay.sources[0]!.originalHash).toBe(sha(e.original));
    expect(e.fetch).toHaveBeenCalledTimes(5);
  }, 120000);
  it('rejects model-visible but wrong derived identities and synthetic separator citations in the real tool/check/delivery loop', async () => {
    for (const mode of ['wrong-derived', 'separator'] as const) {
      const e = await setup();
      await e.pipeline(mode);
      const research = await e.research();
      expect(research.check!.deliveryEligible).toBe(false);
      expect(research.check!.items.find((item) => item.targetKind === 'SOURCE')!.status).toBe(
        'FAIL',
      );
      await expect(attemptReview(e, ackOf(research))).rejects.toMatchObject({
        code: 'STALE_INPUT',
      });
      const delivered = await e.state();
      expect(delivered.view.task.status).toBe('READY');
      expect(delivered.state.candidate).toBeNull();
      expect(delivered.reviews).toEqual([]);
      expect(delivered.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(e.fetch).toHaveBeenCalledTimes(5);
    }
  }, 120000);
  it('detects original corruption on independent recheck, refuses waiver and enforces subsequent task revocation', async () => {
    const e = await setup();
    await e.pipeline();
    const before = await e.state(),
      research = await e.research();
    const originalPath = join(e.directory, 'artifacts', e.document.origin.originalHash);
    expect(sha(readFileSync(originalPath))).toBe(sha(e.original));
    writeFileSync(originalPath, 'Fault injection: corrupt frozen original');
    const failed = (await e.service.handle('desktop.checkUserResearch', {
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      expectedPolicyRevision: research.policy!.revision,
      dossier: refOf(research),
    })) as UserResearchView;
    expect(failed.check!.deliveryEligible).toBe(false);
    expect(failed.check!.items.find((item) => item.targetKind === 'SOURCE')!.status).toBe(
      'HARNESS_ERROR',
    );
    expect(failed.check!.usage).toMatchObject({
      pdfOriginalBytes: e.original.length,
      pdfOriginalReads: 1,
    });
    await expect(attemptReview(e, ackOf(failed))).rejects.toMatchObject({
      code: 'STALE_INPUT',
    });
    const current = await e.state();
    await e.service.handle('desktop.revokeUserKnowledge', {
      taskId: e.taskId,
      expectedRevision: current.view.task.revision,
      expectedAuthorizationVersion: current.view.task.authorizationVersion,
    });
    await expect(
      e.service.handle('desktop.getKnowledgeDocumentTextPage', {
        ...e.identity,
        scope: {
          kind: 'TASK',
          taskId: e.taskId,
          expectedAuthorizationVersion: current.view.task.authorizationVersion,
        },
      }),
    ).rejects.toBeDefined();
    expect((await e.state()).view.task.status).toBe('READY');
    expect((await e.state()).view.budget).toMatchObject({ spent: 50, reserved: 0, unknown: 0 });
    expect(e.fetch).toHaveBeenCalledTimes(5);
  }, 120000);
});
