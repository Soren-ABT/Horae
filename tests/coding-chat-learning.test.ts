import assert from 'node:assert/strict';
import { it } from 'vitest';
import { z } from 'zod';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ContextSourceRef } from '../packages/contracts/src/context-runtime.js';
import { ExperienceActionSchema } from '../packages/contracts/src/runtime-learning.js';
import { MemoryUpdateSchema } from '../packages/contracts/src/context-runtime.js';
import { ProcedureDefinitionSchema } from '../packages/contracts/src/procedures.js';
import { codingSchemas, initialCodingSchemas, recallSchemas, restoreRecallSchemas } from '../packages/kernel/src/coding-chat-schemas.js';
import { memoryPolicy } from '../packages/kernel/src/context-memory-policy.js';
import {
  MemoryApplicationInputSchema,
  MemoryFeedbackInputSchema,
} from '../packages/contracts/src/memory-learning.js';
import {
  codingLearningSchemas,
  codingSourcesWithoutMemory,
} from '../packages/kernel/src/coding-chat-learning.js';

const schema = (type: z.ZodType) =>
  JSON.parse(canonicalJson(JSON.parse(JSON.stringify(z.toJSONSchema(type)))));
const application = schema(MemoryApplicationInputSchema);
const feedback = schema(MemoryFeedbackInputSchema);
const h = 'a'.repeat(64);
const tool: ContextSourceRef = {
  kind: 'tool',
  id: 'loaded',
  artifactHash: h,
  contentHash: h,
  exposure: 'CONTENT',
  offsetBytes: 0,
  lengthBytes: 1,
};
const packet = {
  version: 1,
  mode: 'coding',
  memoryPolicy: 'Preserve this policy.',
  taskMemory: {
    authority: 'task',
    entries: [],
    directory: [],
    receipts: [],
    dependencyOmissions: [],
    procedures: [],
    feedback: { applications: [], exposures: [], comparisons: [], comparisonExperiences: [] },
  },
  projectMemory: {
    projectId: 'p',
    authority: 'project',
    entries: [],
    proposals: [],
    omitted: [],
    sourceOriginals: [],
    receipts: [],
    newObservations: 0,
    personal: { entries: [], proposals: [] },
  },
  availableMemoryApplicationSchema: application,
  availableMemoryFeedbackSchema: feedback,
  availableExperienceActionSchema: { preserve: 1 },
  availableProcedureProposalSchema: { preserve: 2 },
  availableMemoryUpdateSchema: { preserve: 3 },
  rootAuthority: { grant: 'unchanged' },
  messages: [{ text: JSON.stringify({ availableMemoryApplicationSchema: application }) }],
};

it('retains all five item types and every action when a single recall has prior memory', () => {
  const source = { ...packet, memoryPolicy,
    projectMemory:{...packet.projectMemory, entries:[{ id:'entry', version:h }]},
    availableExperienceActionSchema:schema(ExperienceActionSchema),
    availableProcedureProposalSchema:schema(ProcedureDefinitionSchema),
    availableMemoryUpdateSchema:schema(MemoryUpdateSchema) };
  const frozen=structuredClone(source);
  const projection=recallSchemas(source);
  const full=projection.optionalProposalItemTypes as Record<string,string>;
  assert.ok(full);
  assert.match(full.memoryApplications!,/memoryId.*version:Hash.*conditions\?:Conditions/);
  assert.match(full.memoryFeedback!,/applicationId.*sourceHashes:List<Hash,1,8>/);
  assert.match(full.experienceActions!,/'PROPOSE'.*'ACCEPT'.*'REJECT'.*'RETIRE'/);
  assert.ok(JSON.stringify(projection).length<JSON.stringify(source).length);
  assert.deepEqual(restoreRecallSchemas(JSON.parse(JSON.stringify(projection))),codingSchemas(source,true));
  assert.deepEqual(source,frozen);
  for(const field of Object.keys(source).filter(k=>k.startsWith('available'))){
    const changed={...source,[field]:{...source[field as keyof typeof source] as object,additionalProperties:true}};
    assert.equal(recallSchemas(changed).optionalProposalItemTypes,undefined);
    assert.equal(restoreRecallSchemas({...projection,[field]:false}),undefined);
  }
  for(const k of Object.keys(full)){
    const copy=structuredClone(projection);
    delete (copy.optionalProposalItemTypes as Record<string,unknown>)[k];
    assert.equal(restoreRecallSchemas(copy),undefined);
  }
  assert.equal(recallSchemas({...source,memoryPolicy:'custom'}).optionalProposalItemTypes,undefined);
  full.memoryFeedback='forged';
  assert.equal(restoreRecallSchemas(projection),undefined);
  assert.ok(restoreRecallSchemas(recallSchemas(source)));
});

it('keeps unknown fields, nonempty contexts and custom policies on JSON Schema', () => {
  const source = { ...packet,memoryPolicy, projectToolObservations: [],
    availableExperienceActionSchema:schema(ExperienceActionSchema),
    availableProcedureProposalSchema:schema(ProcedureDefinitionSchema),
    availableMemoryUpdateSchema:schema(MemoryUpdateSchema) };
  const frozen=structuredClone(source);
  const initial=initialCodingSchemas(source,[],true);
  assert.deepEqual(initial.taskMemory,{authority:source.taskMemory.authority,emptyInPacket:true});
  assert.deepEqual(initial.projectMemory,{authority:source.projectMemory.authority,
    projectId:source.projectMemory.projectId, newObservations:0, emptyInPacket:true});
  for(const update of [
    {projectMemory:{...source.projectMemory,omitted:[{id:'held'}]}},
    {projectMemory:{...source.projectMemory,personal:{entries:[{}],proposals:[]}}},
    {taskMemory:{...source.taskMemory,feedback:{...source.taskMemory.feedback,applications:[{}]}}},
    {taskMemory:{...source.taskMemory,extra:[]}},
    {managedContext:{}},
    {sourceRecallPages:[]},
    {userSupplements:[{}]},
    {memoryPolicy:'custom'},
    {optionalProposalItemTypes:{external:true}},
  ]){
    const custom={...source,...update};
    const result=initialCodingSchemas(custom,[],true);
    assert.deepEqual(result.taskMemory,custom.taskMemory);
    assert.deepEqual(result.projectMemory,custom.projectMemory);
  }
  const types=JSON.parse(JSON.stringify(initial.optionalProposalItemTypes));
  assert.match(types.memoryUpdates,/key:Text<1,100>/);
  assert.equal(types.Identifier, 'Text<1,160>');
  assert.equal(types.Name, 'Text<1,128>');
  assert.equal(types.Detail, 'Text<1,512>');
  assert.equal(types.Terms, 'List<Detail,0,16>');
  assert.equal(types.Hints, 'List<Detail,0,8>');
  assert.match(types.memoryUpdates,/aliases\?:Terms/);
  assert.match(types.memoryUpdates,/recheckWhen\?:Hints/);
  assert.match(types.memoryUpdates,/value:Detail\|number\|boolean/);
  assert.match(types.memoryUpdates,/eventTime\?:Text<0,128>/);
  assert.match(types.procedureProposals,/description:Text<0,512>/);
  assert.match(types.procedureProposals,/inputName:Name/);
  assert.match(types.experienceActions,/memoryId:Identifier/);
  assert.match(types.experienceActions,/'PROPOSE'/);
  assert.match(types.experienceActions,/'RETIRE'/);
  assert.doesNotMatch(types.experienceActions,/'ACCEPT'|'REJECT'/);
  assert.match(types.procedureProposals,/tolerance:Range<0,1>/);
  assert.ok(JSON.stringify(initial).length<JSON.stringify(source).length);
  assert.deepEqual(types.DateTime, {
    type:'string',format:'date-time',utc:'YYYY-MM-DDTHH:mm:ss[.digits]Z',
    calendar:'Proleptic Gregorian 0000-9999',hours:'00-23',minutesAndSeconds:'00-59',
    digits:'ASCII only. Optional fraction requires one or more digits.',
  });
  const altered=initial.optionalProposalItemTypes as {DateTime:{utc:string}};
  altered.DateTime.utc='removed';
  for (const key of ['validFrom','validUntil']) {
    for (const field of ['pattern','format','type']) {
      const input=structuredClone(source);
      input.availableMemoryUpdateSchema.properties.details.properties[key][field]='custom';
      assert.equal(initialCodingSchemas(input,[],true).optionalProposalItemTypes,undefined);
      assert.equal(recallSchemas(input).optionalProposalItemTypes,undefined);
    }
  }
  assert.deepEqual(initialCodingSchemas(source,[],true).optionalProposalItemTypes,types);
  assert.deepEqual(source,frozen);
  for (const key of ['availableMemoryUpdateSchema','availableExperienceActionSchema','availableProcedureProposalSchema'] as const) {
    for(const patch of [{description:'custom'}, {additionalProperties:true}, {$id:'private'}]){
      const input={...source,[key]:{...source[key],...patch}};
      const current=initialCodingSchemas(input,[],true);
      assert.equal(current.optionalProposalItemTypes,undefined);
      assert.equal(current[key],input[key]);
    }
  }
  for (const view of [
    initialCodingSchemas(source,[],false),
    initialCodingSchemas(source,[{}],true),
    initialCodingSchemas({...source,memoryPolicy:memoryPolicy+' custom'},[],true),
    initialCodingSchemas({...source,taskMemory:{...packet.taskMemory,entries:[{}]}},[],true),
  ]){
    assert.ok(!('optionalProposalItemTypes' in view));
    assert.ok(view.availableMemoryUpdateSchema && view.availableProcedureProposalSchema);
  }
  const custom={...source,optionalProposalItemTypes:{external:true}};
  assert.deepEqual(initialCodingSchemas(custom,[],true).optionalProposalItemTypes,{external:true});
});

it('only marks unavailable item declarations false in the model copy', () => {
  const frozen = structuredClone(packet);
  assert.equal(codingLearningSchemas(packet), packet);
  assert.equal(codingLearningSchemas(packet, false), packet);
  for (const sources of [[], [{ sources: [tool] }]]) {
    const clear = codingSourcesWithoutMemory(sources);
    assert.equal(clear, true);
    assert.deepEqual(codingLearningSchemas(packet, clear), {
      ...packet,
      availableMemoryApplicationSchema: false,
      availableMemoryFeedbackSchema: false,
    });
  }
  assert.deepEqual(packet, frozen);
});

it('keeps both declarations for retained or previously issued memory exposure', () => {
  assert.equal(codingSourcesWithoutMemory([{ sources: [] }]), false);
  assert.equal(codingSourcesWithoutMemory([{ sources: [tool] }, { sources: [] }]), false);
  const bound = { ...tool, memoryIdentity: { id: 'A', kind: 'memory', version: h } };
  const kinds = ['memory', 'project-memory', 'personal-memory', 'memory-case', 'future-source'];
  for (const source of [bound, { ...tool, id: 'experience-proposal-x' },
      { ...tool, id: 'personal-proposal-x' }, ...kinds.map((kind) => ({ ...tool, kind }))]) {
    const group = { sources: [tool, source] };
    assert.equal(codingSourcesWithoutMemory([group]), false);
    assert.equal(codingSourcesWithoutMemory([], group), false);
  }
});

it('only withholds reviews of undisclosed proposals, retaining proposal and retirement support', () => {
  const action = schema(ExperienceActionSchema);
  const source = { ...packet, memoryPolicy, projectToolObservations: [], availableExperienceActionSchema: action };
  const frozen = structuredClone(source);
  const names = (p: Record<string,unknown>) => JSON.parse(JSON.stringify(p.availableExperienceActionSchema))
    .oneOf.map((a:{properties:{action:{const:string}}})=>a.properties.action.const);
  const plain = initialCodingSchemas(source, [], true);
  assert.deepEqual(names(plain), ['PROPOSE', 'RETIRE']);
  assert.equal(plain.memoryPolicy, memoryPolicy.replace(
    / Declare memoryApplications .*?counterexamples\./, ''));
  const full = ['PROPOSE', 'ACCEPT', 'REJECT', 'RETIRE'];
  assert.deepEqual(names(initialCodingSchemas(source, [], false)), full);
  assert.deepEqual(names(initialCodingSchemas(source, [{}], true)), full);
  for (const extra of [
    {projectMemory:{...source.projectMemory, proposals:[{}]}},
    {projectMemory:{...source.projectMemory, personal:{...source.projectMemory.personal, proposals:[{}]}}},
    {projectToolObservations:[{}]}, {artifacts:[{}]}, {stageRecallPages:[{}]}, {userSupplements:[{}]},
    {managedContext:{}}, {availableMemoryFeedbackSchema:false},
  ]) assert.deepEqual(names(initialCodingSchemas({...source,...extra}, [], true)),full);
  for(const variant of [{...action,title:'ext'}, {...action,oneOf:action.oneOf.slice().reverse()}]) {
    const view=initialCodingSchemas({...source,availableExperienceActionSchema:variant}, [], true);
    assert.equal(view.availableExperienceActionSchema,variant);
  }
  const custom = memoryPolicy+' Use my policy.';
  assert.equal(initialCodingSchemas({...source,memoryPolicy:custom}, [],true).memoryPolicy,custom);
  assert.deepEqual(source,frozen);
});

it('preserves declarations for tool-based feedback, hidden sources and unknown extensions', () => {
  const t = packet.taskMemory,
    p = packet.projectMemory;
  const entry = [{ id: 'A' }];
  const changes = [
    { taskMemory: { ...t, feedback: { ...t.feedback, applications: entry } } },
    { taskMemory: { ...t, feedback: { ...t.feedback, exposures: entry } } },
    { taskMemory: { ...t, entries: entry } },
    { taskMemory: { ...t, directory: entry } },
    { taskMemory: { ...t, feedback: undefined } },
    { taskMemory: { ...t, notices: [] } },
    { projectMemory: { ...p, entries: entry } },
    { projectMemory: { ...p, personal: { ...p.personal, entries: entry } } },
    { projectMemory: { ...p, proposals: entry } },
    { projectMemory: { ...p, newObservations: 1 } },
    { projectMemory: { ...p, other: [] } },
    { projectMemory: null },
    { mode: 'research' },
    { version: 2 },
    { sourceRecallPages: entry },
    { managedContext: { blocks: entry } },
    { localHistory: { sourceRecallPages: entry } },
    { availableMemoryApplicationSchema: { ...application, extension: true } },
    { availableMemoryFeedbackSchema: { ...feedback, $id: 'custom' } },
  ];
  for (const patch of changes) {
    const current = { ...packet, ...patch };
    assert.equal(codingLearningSchemas(current, true), current);
  }
});
