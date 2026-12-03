import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { openStore, ArtifactStore } from '../dist/packages/storage/src/index.js';
import { canonicalJson, BASELINE_POLICY } from '../dist/packages/contracts/src/index.js';
import { RuntimeAuthority } from '../dist/packages/kernel/src/runtime-state.js';
import { TaskMemoryAuthority } from '../dist/packages/kernel/src/context-runtime.js';
import { ProjectMemoryAuthority } from '../dist/packages/kernel/src/project-memory.js';
import { HarnessPolicyAuthority } from '../dist/packages/kernel/src/harness-policy.js';
import { buildUserContext } from '../dist/packages/kernel/src/user-context.js';
import { orderReadyWork } from '../dist/packages/kernel/src/team-scheduler.js';
import { assessChange, measureRecords } from '../dist/packages/kernel/src/condition-impact.js';
export async function runMechanisms(output) {
  output = resolve(output);
  await mkdir(output, { recursive: true });
  const dir = await mkdtemp(join(output, 'runtime-mechanisms-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  const task = {
    id: 'task',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    allowedCapabilities: ['workspace.edit'],
  };
  const memory = new TaskMemoryAuthority(store, artifacts),
    policy = new HarnessPolicyAuthority(store, artifacts);
  new RuntimeAuthority(store, artifacts).create(task.id, 'SINGLE');
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, { goal: 'needle' });
  const texts = [
    'needle is the early experimental constraint.',
    'recent unrelated work 1',
    'recent unrelated work 2',
    'recent unrelated work 3',
  ];
  const sources = texts.map((text, i) => ({
    id: `source-${i}`,
    artifactHash: artifacts.put(text).hash,
  }));
  function remember(key, content, refs, kind = 'EPISODE') {
    store.putRecord('runtime-context-view', key, {
      taskId: task.id,
      scopeId: null,
      operationId: key,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      sources: refs.map((r) => ({ ...r, exposure: 'CONTENT' })),
    });
    const receipt = memory.apply(task, null, key, [
      { key, kind, content, sources: refs, disposition: 'REMEMBER', expectedVersion: null },
    ]);
    assert.equal(receipt[0].status, 'COMMITTED');
    return store.listRecords('task-memory').find((e) => e.key === key);
  }
  for (let i = 0; i < texts.length; i++) remember(`note-${i}`, texts[i], [sources[i]]);
  const scopes = [
    { id: 'long', state: 'READY', dependencies: [], readySequence: 1, estimatedRemainingTurns: 8 },
    { id: 'short', state: 'READY', dependencies: [], readySequence: 2, estimatedRemainingTurns: 2 },
  ];
  const variants = [];
  for (const context of ['RECENT', 'RELEVANT'])
    for (const recall of ['RECENCY', 'SOURCE_MATCH'])
      for (const scheduler of ['CRITICAL_PATH', 'CONDITIONAL']) {
        const manifest = {
          ...BASELINE_POLICY,
          name: `${context}/${recall}/${scheduler}`,
          context: { ...BASELINE_POLICY.context, selector: context },
          memory: { ...BASELINE_POLICY.memory, selector: recall, taskEntries: 2 },
          scheduler,
        };
        const version = policy.publish(manifest);
        policy.select(task.id, version.hash, true);
        policy.freeze(task.id, version.hash);
        store.putRecord('user-state', task.id, { runId: version.hash });
        const notes = memory.view(task, null),
          compiled = buildUserContext({
            taskId: task.id,
            turnId: 'probe',
            turnOrdinal: 1,
            mode: 'general',
            inputVersion: 1,
            contractVersion: 1,
            root: {
              goal: 'needle',
              hardConstraints: [],
              acceptanceCriteria: [
                {
                  id: 'source-check',
                  text: 'Retain the needle condition with its original source.',
                },
              ],
            },
            historySelector: context,
            taskMemory: notes,
            messages: texts.map((text, i) => ({
              id: `message-${i}`,
              sequence: i + 1,
              role: 'assistant',
              text,
              artifactHash: sources[i].artifactHash,
              inputVersion: 1,
              contractVersion: 1,
            })),
          });
        const loaded = JSON.parse(
          compiled.prompt.split('BEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET')[0],
        );
        const record = {
          policyHash: version.hash,
          components: { context, recall, scheduler },
          loadedMessageIds: loaded.messages.map((m) => m.id),
          loadedMemoryKeys: notes.entries.map((m) => m.key),
          schedule: orderReadyWork(scopes, () => true, { mode: scheduler, availableTurns: 3 }).map(
            (x) => x.scopeId,
          ),
          actualContextHash: artifacts.put(compiled.prompt).hash,
        };
        assert.equal(record.loadedMessageIds.includes('message-0'), context === 'RELEVANT');
        assert.equal(record.loadedMemoryKeys.includes('note-0'), recall === 'SOURCE_MATCH');
        assert.equal(record.schedule[0], scheduler === 'CONDITIONAL' ? 'short' : 'long');
        variants.push(record);
      }
  const original = store.listRecords('task-memory').find((e) => e.key === 'note-0');
  const reflection = remember(
    'reflection',
    'Hypothesis about the old needle finding.',
    [{ id: original.id, artifactHash: original.version }],
    'HYPOTHESIS',
  );
  const snapshotHash = artifacts.put('fixed-project-context').hash;
  store.putRecord('navigation-project', 'project', {
    id: 'project',
    roots: [{ snapshotId: 'snapshot' }],
    deletedAt: null,
  });
  store.putRecord('navigation-conversation', task.id, { taskId: task.id, projectId: 'project' });
  store.putRecord('project-snapshot', 'snapshot', { manifestHash: snapshotHash });
  store.putRecord('user-project-grant', task.id, {
    state: 'ACTIVE',
    authorizationVersion: 1,
    snapshotId: 'snapshot',
    manifestHash: snapshotHash,
  });
  const shared = new ProjectMemoryAuthority(store, artifacts);
  shared.apply(task, null, 'propose-reflection', [
    {
      action: 'PROPOSE',
      memoryId: reflection.id,
      memoryVersion: reflection.version,
      key: 'reflected-needle',
      expectedVersion: null,
    },
  ]);
  const proposal = shared.view(task, null).proposals[0];
  shared.apply(
    task,
    null,
    'accept-reflection',
    [{ action: 'ACCEPT', proposalId: proposal.proposalId, proposalHash: proposal.proposalHash }],
    true,
  );
  const recalled = shared.view(task, null);
  assert.deepEqual(recalled.sourceOriginals, [sources[0].artifactHash]);
  assert.equal(recalled.newObservations, 0);
  store.putRecord('task-memory', original.id, { ...original, state: 'INVALIDATED' });
  assert.equal(shared.view(task, null).entries.length, 0);
  const previous = {
    id: 'latency',
    source: { objectId: 'source', version: 'a'.repeat(64) },
    recordIds: ['a', 'b', 'c'],
    quantity: 'latency',
    unit: 'ms',
    metric: 'MEAN',
    representation: 'RAW',
    programHash: 'b'.repeat(64),
    environmentHash: 'c'.repeat(64),
    observationId: 'measurement',
    witnessHashes: ['a'.repeat(64)],
  };
  const scenarios = [
    ['preference-only', {}, true, 'REUSE'],
    ['raw-new-metric', { metric: 'P95_NEAREST_RANK' }, true, 'REINTERPRET'],
    ['only-aggregate', { metric: 'P95_NEAREST_RANK' }, false, 'NEW_EXECUTION'],
    ['changed-program', { programHash: 'd'.repeat(64) }, true, 'NEW_EXECUTION'],
    ['changed-environment', { environmentHash: 'e'.repeat(64) }, true, 'NEW_EXECUTION'],
  ];
  const impact = scenarios.map(([name, delta, raw, expectedAction]) => {
    const minimum = assessChange({
      previous,
      target: { ...previous, ...delta },
      sourceReadable: true,
      rawSourceAvailable: raw,
    });
    assert.equal(minimum.action, expectedAction);
    // Every preserved/recomputed fixture is rechecked, including the items the policy did not flag.
    const checkedValue = measureRecords([1, 2, 97], delta.metric ?? previous.metric);
    if (name === 'raw-new-metric') assert.equal(checkedValue, 97);
    return {
      name,
      minimum,
      checkedValue,
      alternatives: {
        fullRedo: { action: 'NEW_EXECUTION', extraExecution: expectedAction !== 'NEW_EXECUTION' },
        hashOnly: { action: 'REUSE', correct: expectedAction === 'REUSE' },
        fixedFiniteRule: { action: expectedAction, correct: true },
      },
    };
  });
  const report = {
    purpose: 'MECHANISM',
    modelCalls: 0,
    defaultEligible: false,
    X1: {
      fixedAndConditionalOrders: variants.filter(
        (v) => v.components.context === 'RECENT' && v.components.recall === 'RECENCY',
      ),
    },
    X2: {
      memoryVariants: variants.filter(
        (v) => v.components.context === 'RECENT' && v.components.scheduler === 'CRITICAL_PATH',
      ),
      reflection: {
        kind: reflection.kind,
        sourceOriginals: recalled.sourceOriginals,
        newObservations: 0,
        withdrawnAfterOriginalInvalidation: true,
      },
      auxiliary: {
        validation: 'existing reasoning actor and Electron protocol fixtures',
        modelQualityMeasured: false,
      },
    },
    X3: {
      fullFactorial: variants,
      dimensions: ['context', 'memory', 'scheduler'],
      modelQualityMeasured: false,
    },
    X4: impact,
  };
  await writeFile(join(dir, 'mechanisms.json'), JSON.stringify(report, null, 2));
  store.close();
  return join(dir, 'mechanisms.json');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--output');
  if (at < 0 || !process.argv[at + 1]) throw Error('Required: --output');
  console.log(await runMechanisms(process.argv[at + 1]));
}
