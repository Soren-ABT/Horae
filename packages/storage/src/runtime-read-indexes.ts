import type Database from 'better-sqlite3';
import { installEvaluationTraceIndexes } from './evaluation-trace-records.js';

/** Rebuildable reverse edges only; the semantic-index JSON remains authoritative. */
export function rebuildRuntimeSemanticCalls(db: Database.Database): void {
  db.exec(`
    DELETE FROM runtime_semantic_calls;
    INSERT INTO runtime_semantic_calls(index_record_id,operation_id)
      SELECT DISTINCT r.id,c.value FROM records r,json_each(r.json,'$.calls') c
      WHERE r.kind='context-semantic-index' AND c.type='text';
  `);
}

/** Called inside Store's initialization transaction, including old schema-7 stores. */
export function installRuntimeReadIndexes(db: Database.Database): void {
  installEvaluationTraceIndexes(db);
  const existing = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_semantic_calls'")
    .get();
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_evidence_identity ON records(id,kind);
    CREATE INDEX IF NOT EXISTS records_evidence_task ON records(json_extract(json,'$.taskId'),kind,id)
      WHERE json_type(json,'$.taskId')='text';
    CREATE INDEX IF NOT EXISTS records_blind_review_receipt ON records(json_extract(json,'$.receiptHash'),id)
      WHERE kind='evaluation-blind-review';
    CREATE INDEX IF NOT EXISTS records_context_job_consumer_run ON records(
      json_extract(json,'$.consumer.taskId'),json_extract(json,'$.consumer.runId'),id)
      WHERE kind='context-job';
    CREATE INDEX IF NOT EXISTS records_visual_page_consumer ON records(
      json_extract(json,'$.consumer.taskId'),json_extract(json,'$.consumer.runId'),json_extract(json,'$.jobId'),id)
      WHERE kind='context-visual-page';
    CREATE INDEX IF NOT EXISTS records_context_job_task_operation ON records(
      json_extract(json,'$.consumer.taskId'),json_extract(json,'$.operationId'),id) WHERE kind='context-job';
    CREATE INDEX IF NOT EXISTS records_context_job_task_state ON records(
      json_extract(json,'$.consumer.taskId'),json_extract(json,'$.state'),id) WHERE kind='context-job';
    CREATE INDEX IF NOT EXISTS records_user_turn_task_operation ON records(
      json_extract(json,'$.taskId'),json_extract(json,'$.operationId'),id) WHERE kind='user-turn';
    CREATE INDEX IF NOT EXISTS records_cluster_turn_unobserved ON records(
      json_extract(json,'$.taskId'),json_extract(json,'$.operationId'))
      WHERE kind='cluster-turn' AND coalesce(json_extract(json,'$.observed'),0)=0;
    CREATE INDEX IF NOT EXISTS records_tasks_verifying ON records(id)
      WHERE kind='task' AND json_extract(json,'$.status')='VERIFYING';
    CREATE INDEX IF NOT EXISTS records_by_state
      ON records(kind,json_extract(json,'$.state'),id) WHERE json_type(json,'$.state')='text';
    CREATE INDEX IF NOT EXISTS records_unsettled_subagents ON records(id)
      WHERE kind='subagent' AND coalesce(json_extract(json,'$.settledAt'),'')='';
    CREATE INDEX IF NOT EXISTS records_recoverable_imports ON records(kind,coalesce(json_extract(json,'$.ownerEpoch'),0),id)
      WHERE kind IN ('attachment-intake','knowledge-pdf-import')
        AND coalesce(json_extract(json,'$.state'),'') NOT IN ('READY','FAILED','CANCELLED');
    CREATE INDEX IF NOT EXISTS records_selected_candidate ON records(
      json_extract(json,'$.taskId'),json_extract(json,'$.artifactHash')) WHERE kind='candidate-selection';
    CREATE INDEX IF NOT EXISTS records_cluster_turn_scope_ordinal ON records(
      json_extract(json,'$.scopeId'),json_extract(json,'$.ordinal'),
      coalesce(json_extract(json,'$.scopeEpoch'),1),id) WHERE kind='cluster-turn';
    CREATE INDEX IF NOT EXISTS records_cluster_result_turn ON records(
      json_extract(json,'$.scopeId'),json_extract(json,'$.turn'),
      coalesce(json_extract(json,'$.scopeEpoch'),1),id) WHERE kind='cluster-tool-result';
    CREATE INDEX IF NOT EXISTS records_evaluation_receipt_task ON records(
      json_extract(json,'$.trial.taskId'),id) WHERE kind='evaluation-trial-receipt';
    CREATE INDEX IF NOT EXISTS records_runtime_object_version ON records(
      json_extract(json,'$.taskId'),json_extract(json,'$.authorizationVersion'),json_extract(json,'$.ref.version'),id)
      WHERE kind='runtime-object';
    CREATE INDEX IF NOT EXISTS records_unfinished_user_runs ON records(id)
      WHERE kind='user-run' AND json_extract(json,'$.state') IN ('ACTIVE','PAUSING');
    CREATE INDEX IF NOT EXISTS records_pending_runtime_switches ON records(id)
      WHERE kind='runtime-switch-current' AND json_extract(json,'$.state') IN ('DRAINING','BLOCKED');
    CREATE INDEX IF NOT EXISTS records_reading_plan_consumer_run ON records(
      json_extract(json,'$.consumer.taskId'),json_extract(json,'$.consumer.runId'),id)
      WHERE kind='context-reading-plan';
    CREATE INDEX IF NOT EXISTS records_context_reading_task_run ON records(
      json_extract(json,'$.taskId'),json_extract(json,'$.runId'),id)
      WHERE kind='context-reading';
    CREATE INDEX IF NOT EXISTS records_model_context_job
      ON records(json_extract(json,'$.contextJobId'),id) WHERE kind='model-execution';
    CREATE INDEX IF NOT EXISTS records_operation_task_identity
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.id'),id)
      WHERE kind='operation';
    CREATE TABLE IF NOT EXISTS runtime_semantic_calls (
      index_record_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      PRIMARY KEY(index_record_id,operation_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS runtime_semantic_calls_operation
      ON runtime_semantic_calls(operation_id,index_record_id);
    CREATE TRIGGER IF NOT EXISTS runtime_semantic_calls_insert AFTER INSERT ON records
      WHEN NEW.kind='context-semantic-index' BEGIN
        INSERT INTO runtime_semantic_calls(index_record_id,operation_id)
          SELECT DISTINCT NEW.id,c.value FROM json_each(NEW.json,'$.calls') c
          WHERE c.type='text';
      END;
    CREATE TRIGGER IF NOT EXISTS runtime_semantic_calls_update AFTER UPDATE ON records
      WHEN OLD.kind='context-semantic-index' OR NEW.kind='context-semantic-index' BEGIN
        DELETE FROM runtime_semantic_calls
          WHERE OLD.kind='context-semantic-index' AND index_record_id=OLD.id;
        INSERT INTO runtime_semantic_calls(index_record_id,operation_id)
          SELECT DISTINCT NEW.id,c.value FROM json_each(NEW.json,'$.calls') c
          WHERE NEW.kind='context-semantic-index' AND c.type='text';
      END;
    CREATE TRIGGER IF NOT EXISTS runtime_semantic_calls_delete AFTER DELETE ON records
      WHEN OLD.kind='context-semantic-index' BEGIN
        DELETE FROM runtime_semantic_calls WHERE index_record_id=OLD.id;
      END;
  `);
  if (!existing) rebuildRuntimeSemanticCalls(db);
}
