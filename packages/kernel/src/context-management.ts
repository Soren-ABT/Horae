import { type Task, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  type ContextConsumerRef,
  type ContextJob,
  type ContextNextResult,
} from '../../contracts/src/context-management.js';
import type { KnowledgeBinding } from '../../contracts/src/knowledge.js';

import type { ArtifactStore, Store } from '../../storage/src/index.js';

import { type CompiledContext } from './context-candidates.js';

import { ContextDocumentAuthority } from './context-documents.js';

import { ContextManagementState, type ContextPreparation } from './context-management-state.js';
import { ContextManagementPreparation } from './context-management-prepare.js';
import { ContextManagementReads } from './context-management-reads.js';
import { ContextManagementDispatch } from './context-management-dispatch.js';
import { ContextManagementObservation } from './context-management-observe.js';
import { ContextManagementPublication } from './context-management-publication.js';
export type { ContextPreparation } from './context-management-state.js';
/** Stable public facade; each phase owns only its job/state/read/publication responsibility. */
export class ContextManagementAuthority {
  private state: ContextManagementState;
  private preparation: ContextManagementPreparation;
  private dispatch: ContextManagementDispatch;
  private observation: ContextManagementObservation;
  constructor(store: Store, artifacts: ArtifactStore) {
    this.state = new ContextManagementState(store, artifacts);
    const reader = new ContextManagementReads(store, artifacts, this.state);
    const publication = new ContextManagementPublication(store, artifacts, this.state);
    this.observation = new ContextManagementObservation(
      store,
      artifacts,
      this.state,
      reader,
      publication,
    );
    this.dispatch = new ContextManagementDispatch(
      store,
      artifacts,
      this.state,
      reader,
      (task, operationId, job) => this.observation.observe(task, operationId, job),
    );
    this.preparation = new ContextManagementPreparation(store, artifacts, this.state);
  }
  get(id: string) {
    return this.state.get(id);
  }
  rendered(task: Task, jobId: string, result: Parameters<ContextDocumentAuthority['rendered']>[1]) {
    return this.state.rendered(task, jobId, result);
  }
  sync(task: Task) {
    return this.state.sync(task);
  }
  abandon(id: string, reason: string) {
    return this.state.abandon(id, reason);
  }
  isCurrent(task: Task, job: ContextJob) {
    return this.state.isCurrent(task, job);
  }
  assertRelease(task: Task, execution: ModelExecutionRecord) {
    return this.state.assertRelease(task, execution);
  }
  prepare<T extends CompiledContext>(
    task: Task,
    consumer: ContextConsumerRef,
    context: T,
    knowledgeBindings: KnowledgeBinding[],
    maxBytes: number,
  ): { context: T; contextJobId?: string } {
    return this.preparation.prepare(task, consumer, context, knowledgeBindings, maxBytes);
  }
  next(
    task: Task,
    id: string,
    prepare: (input: ContextPreparation) => ModelExecutionRecord,
  ): ContextNextResult {
    return this.dispatch.next(task, id, prepare);
  }
  observe(task: Task, operationId: string, job?: ContextJob) {
    return this.observation.observe(task, operationId, job);
  }
}
