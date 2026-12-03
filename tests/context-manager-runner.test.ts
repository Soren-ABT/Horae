import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { runUserTask } from '../dist/packages/kernel/src/user-runner.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { extractFrozenPdf } from '../packages/documents/src/broker.js';
import { makePdf } from './helpers/pdf-fixtures.js';

const environments: Array<{ client: KernelClient; directory: string }> = [];
afterEach(async () => {
  for (const { client, directory } of environments.splice(0)) {
    await client.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-context-runner-')
    )
      throw Error('CLEANUP_PATH');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
it.each(
  (['SINGLE', 'ULTRA'] as const).flatMap((strategy) =>
    (['BASIC', 'HYBRID', 'VISION'] as const).map((scenario) => ({ strategy, scenario })),
  ),
)(
  'runs $scenario API management through the real worker and $strategy controller',
  async ({ strategy, scenario }) => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-context-runner-')),
      client = await KernelClient.open(directory);
    environments.push({ directory, client });
    const resource = (operation: string, input: unknown) =>
      client.request('resources.command', { operation, input });
    await resource('api.save', {
      record: {
        version: 2,
        id: 'api',
        revision: 1,
        label: 'Offline',
        provider: 'openai',
        endpoint: 'https://offline.invalid/v1',
        credentialRef: randomUUID(),
        credentialGeneration: 1,
        quotaGroupId: 'fixture',
        quota: { concurrency: 4 },
        enabled: true,
        deleted: false,
      },
      expectedRevision: null,
    });
    for (const id of ['manager', 'executor', 'embedding', 'vision'])
      await resource('model.save', {
        id,
        apiConnectionId: 'api',
        model: id,
        maxOutputTokens: 4096,
        capabilities: {
          contextTokens: 262144,
          structuredText: id !== 'embedding',
          ...(id === 'embedding'
            ? { embedding: { dimensions: 2, version: 'fixture-v1', normalization: 'L2' } }
            : {}),
          ...(id === 'vision' ? { vision: true } : {}),
        },
      });
    for (const role of ['LARGE_EXECUTOR', 'COMMANDER', 'CONTEXT', 'EMBEDDING', 'VISION'])
      await resource('pool.save', {
        role,
        expectedRevision: 0,
        members: [
          {
            modelEntryId:
              role === 'CONTEXT'
                ? 'manager'
                : role === 'EMBEDDING'
                  ? 'embedding'
                  : role === 'VISION'
                    ? 'vision'
                    : 'executor',
          },
        ],
        defaultModelEntryId:
          role === 'CONTEXT'
            ? 'manager'
            : role === 'EMBEDDING'
              ? 'embedding'
              : role === 'VISION'
                ? 'vision'
                : 'executor',
      });
    await resource('preferences.save', {
      expectedRevision: 0,
      contextManagement: true,
      autoReasoning: false,
    });
    const taskId = randomUUID(),
      input = {
        requestId: randomUUID(),
        taskId,
        strategy,
        goal: 'Produce one checked result',
        autoReasoning: false,
      };
    const opened = await client.request<any>('control.resourceTaskOpen', {
      id: randomUUID(),
      hash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      input,
    });
    expect(opened.result.runId).toBeTruthy();
    let runId = opened.result.runId,
      documentId = '';
    if (scenario !== 'BASIC') {
      const artifacts = new ArtifactStore(directory);
      const original = artifacts.put(
        makePdf(
          scenario === 'VISION' ? [{ image: true }] : [{ text: 'Measured torque is 17 Nm.' }],
        ),
      );
      const parsed = await extractFrozenPdf(directory, original.hash, original.size);
      const library = createPdfKnowledgeGeneration(
        directory,
        [
          {
            originalHash: original.hash,
            originalSize: original.size,
            documentPath: 'paper.pdf',
            parsed,
          },
        ],
        { id: 'papers', label: 'Papers' },
      );
      documentId = library.manifests[0]!.documentId;
      const control = (kind: string, input: unknown) =>
        client.request(kind, {
          id: randomUUID(),
          hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
          input,
        });
      await control('control.knowledgeRegister', {
        summary: library.summary,
        catalog: getExpectedKnowledgeCatalog(),
      });
      let state = await client.request<UserTaskView>('control.userTask', { taskId });
      await control('control.userBindKnowledge', {
        taskId,
        expectedRevision: state.view.task.revision,
        collectionId: 'papers',
        generationHash: library.summary.generationHash,
      });
      state = await client.request<UserTaskView>('control.userTask', { taskId });
      await control('control.userStart', {
        taskId,
        expectedRevision: state.view.task.revision,
        maxSteps: 4,
      });
      state = await client.request<UserTaskView>('control.userTask', { taskId });
      runId = state.run!.id;
    }
    const models: string[] = [];
    let managers = 0;
    await runUserTask(client, directory, taskId, runId, {
      credential: () => ({
        apiKey: 'offline-fixture-only',
        lease: { apiConnectionId: 'api', credentialGeneration: 1, quotaGroupId: 'fixture' },
      }),
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        models.push(body.model);
        if (body.model === 'embedding') {
          expect(body.input.length).toBeGreaterThan(0);
          return Response.json({
            object: 'list',
            model: body.model,
            data: body.input.map((_s: string, index: number) => ({
              object: 'embedding',
              index,
              embedding: [1, 0],
            })),
            usage: { prompt_tokens: 9, total_tokens: 9 },
          });
        }
        const prompt = JSON.stringify(body);
        const envelope = /BEGIN_CONTEXT_PACKET\\n([\s\S]*?)\\nEND_CONTEXT_PACKET/.exec(prompt);
        let reply;
        if (body.model === 'manager') {
          managers++;
          const decoded = JSON.parse('"' + envelope![1] + '"');
          const packet = JSON.parse(decoded);
          reply = {
            version: 1,
            jobId: packet.jobId,
            snapshotHash: packet.snapshotHash,
            action: 'NO_CHANGE',
            reason: 'Sufficient supplied context',
          };
          if (scenario !== 'BASIC') {
            const proposal = {
              version: 1,
              jobId: packet.jobId,
              snapshotHash: packet.snapshotHash,
              action: 'PROPOSE',
              selection: [],
              summaries: [],
              gaps: [],
              memoryUpdates: [],
              compaction: { mode: 'KEEP' },
              reason: 'Publish read evidence',
            };
            if (scenario === 'HYBRID')
              reply =
                managers === 1
                  ? {
                      version: 1,
                      jobId: packet.jobId,
                      snapshotHash: packet.snapshotHash,
                      action: 'READ',
                      reads: [
                        {
                          kind: 'KNOWLEDGE_SEARCH',
                          collectionId: 'papers',
                          query: 'torque',
                          mode: 'HYBRID',
                          limit: 1,
                          purpose: 'Find the measured torque',
                        },
                      ],
                    }
                  : {
                      ...proposal,
                      selection: packet.loadedSources.map((r: any) => ({
                        kind: 'SOURCE',
                        blockId: r.blockId,
                        representation: 'EXCERPT',
                        range: { offsetBytes: r.offsetBytes, lengthBytes: r.lengthBytes },
                      })),
                    };
            else
              reply =
                managers === 1
                  ? {
                      ...proposal,
                      readingPlans: [
                        {
                          action: 'START',
                          collectionId: 'papers',
                          documentId,
                          visual: 'AUTO',
                          purpose: 'Read the scanned page',
                        },
                      ],
                    }
                  : {
                      ...proposal,
                      unitAnalyses: packet.sequentialReading.flatMap((p: any) =>
                        p.currentUnits.map((u: any) => ({
                          planId: p.id,
                          unitId: u.id,
                          status: 'ANALYZED',
                          note: 'The page contains the observed red square',
                          terms: [],
                          formulas: [],
                          dependencies: [],
                        })),
                      ),
                    };
          }
        } else if (body.model === 'vision') {
          expect(body.input[0].content[1].image_url).toMatch(/^data:image\/jpeg;base64,\/9j/);
          reply = {
            status: 'EXTRACTED',
            blocks: [
              {
                id: 'figure',
                type: 'FIGURE',
                text: 'A red square',
                bbox: [0, 0, 1, 1],
                relatedIds: [],
                continuationOf: null,
                verification: 'CHECKED_AGAINST_PAGE',
              },
            ],
            issues: [],
          };
        } else
          reply = {
            version: 1,
            kind: 'candidate',
            message: 'Checked supplied facts.',
            frontier: { summary: 'Complete', nextSteps: [], unresolved: [] },
          };
        const events = [
          { type: 'response.output_text.delta', delta: JSON.stringify(reply) },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              model: body.model,
              service_tier: 'default',
              output: [],
              usage: {
                input_tokens: 40,
                output_tokens: 20,
                total_tokens: 60,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          },
        ];
        return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      requestTimeoutMs: 3000,
    });
    const current = await client.request<UserTaskView>('control.userTask', { taskId });
    expect(models).toEqual(
      scenario === 'BASIC'
        ? ['manager', 'executor']
        : scenario === 'HYBRID'
          ? ['manager', 'embedding', 'embedding', 'manager', 'executor']
          : ['manager', 'vision', 'manager', 'executor'],
    );
    expect(current.run!.stepsAllocated).toBe(1);
    expect(current.runtime!.contextManagement).toMatchObject({
      calls: models.length - 1,
      spent: models.length - 1,
      active: false,
    });
    // Delivery is the end of the turn: no candidate waits for review, and the
    // next message starts a fresh run.
    expect(current.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(current.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(current.state.candidate).toBeNull();
    expect(current.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(current.reviews).toEqual([]);
    expect(current.view.budget.spent).toBe(models.length);
    if (scenario === 'HYBRID')
      expect(current.runtime!.semanticIndexes).toEqual([
        expect.objectContaining({ state: 'READY', calls: 1 }),
      ]);
    if (scenario === 'VISION')
      expect(current.runtime!.readingPlans).toEqual([
        expect.objectContaining({ state: 'COMPLETE', delivered: 1, analyzed: 1 }),
      ]);
  },
  30000,
);
