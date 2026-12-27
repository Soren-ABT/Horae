import type Database from 'better-sqlite3';
import { ISSUED_DIRECTED_REPORT, RETURNED_REASONING_REPORT } from './reasoning-history-page.js';

// Preserve the old JS !reasoningWorkUnitId filter, including empty legacy values.
export const PUBLIC_MESSAGE = "COALESCE(json_extract(json,'$.reasoningWorkUnitId'),0) IN (0,'')";
export const OPERATION_COST_EXCEEDED =
  "(json_type(json,'$.actualCost')!='null' AND json_extract(json,'$.actualCost')>json_extract(json,'$.reserve'))";
export const MODEL_TOKEN_CEILING_EXCEEDED =
  "(json_extract(json,'$.billing.status')='KNOWN' AND COALESCE(json_extract(json,'$.billing.exceedsDeclaredTokenCeiling'),0) NOT IN (0,''))";

export function installTaskReadIndexes(db: Database.Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS records_reasoning_task_sequence
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.createdSequence'),id)
      WHERE kind='reasoning-work-unit';
    CREATE INDEX IF NOT EXISTS records_returned_reasoning_reports
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.sourceRunId'),
        COALESCE(json_extract(json,'$.consumer.scopeId'),'root'),json_extract(json,'$.createdSequence'),id)
      WHERE ${RETURNED_REASONING_REPORT};
    CREATE INDEX IF NOT EXISTS records_issued_directed_report
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.dialogue.directed.issuedTurnId'),id)
      WHERE ${ISSUED_DIRECTED_REPORT};
    CREATE INDEX IF NOT EXISTS records_inbox_task ON records(json_extract(json,'$.receipt.taskId'),id)
      WHERE kind='user-inbox';
    CREATE INDEX IF NOT EXISTS records_public_message_page
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.sequence'),id)
      WHERE kind='user-message' AND ${PUBLIC_MESSAGE};
    CREATE INDEX IF NOT EXISTS records_public_message_turn
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.turnId'))
      WHERE kind='user-message' AND ${PUBLIC_MESSAGE};
    CREATE INDEX IF NOT EXISTS records_user_turn_page
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.ordinal'),id)
      WHERE kind='user-turn';
    CREATE INDEX IF NOT EXISTS records_reasoning_turn_unit
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.reasoning.workUnitId'),id)
      WHERE kind='user-turn' AND json_extract(json,'$.reasoning.workUnitId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS records_reasoning_turn_advisory
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.reasoningAdvisory.triggerId'),id)
      WHERE kind='user-turn' AND json_extract(json,'$.reasoningAdvisory.triggerId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS events_task_type_seq ON events(task_id,type,seq);
    CREATE INDEX IF NOT EXISTS records_paper_search_task ON records(json_extract(json,'$.taskId'),json_extract(json,'$.createdAt') DESC) WHERE kind='paper-search';
    CREATE INDEX IF NOT EXISTS records_saved_paper_task ON records(json_extract(json,'$.taskId'),json_extract(json,'$.paper.id')) WHERE kind='paper-library-entry';
    CREATE INDEX IF NOT EXISTS records_experiment_identity
      ON records(kind,json_extract(json,'$.experimentId'),id)
      WHERE json_type(json,'$.experimentId')='text';
    CREATE INDEX IF NOT EXISTS records_root_candidate_sequence
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.createdSequence') DESC,id)
      WHERE kind='candidate-version' AND json_type(json,'$.scopeId')='null';
    CREATE INDEX IF NOT EXISTS records_user_turn_run
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.runId'),
        json_extract(json,'$.ordinal'),id) WHERE kind='user-turn';
    CREATE INDEX IF NOT EXISTS records_tool_request_turn
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.sourceTurnId'))
      WHERE kind='user-tool-request';
    CREATE INDEX IF NOT EXISTS records_execution_revision
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.revisionHash'))
      WHERE kind='user-tool-request' AND json_extract(json,'$.call.name')='workspace.run';
    CREATE INDEX IF NOT EXISTS records_human_review_page
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.createdAt'),id)
      WHERE kind='human-review';
    CREATE INDEX IF NOT EXISTS records_operation_unsettled
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.status'),json_extract(json,'$.reserve'))
      WHERE kind='operation' AND json_type(json,'$.actualCost')='null';
    CREATE INDEX IF NOT EXISTS records_operation_unresolved
      ON records(json_extract(json,'$.taskId'),json_extract(json,'$.status'),id)
      WHERE kind='operation' AND json_extract(json,'$.status') IN ('ADMITTED','DISPATCHED','UNKNOWN');
    CREATE INDEX IF NOT EXISTS records_operation_cost_bound
      ON records(json_extract(json,'$.taskId'),${OPERATION_COST_EXCEEDED},id)
      WHERE kind='operation';
    CREATE INDEX IF NOT EXISTS records_model_token_ceiling
      ON records(${MODEL_TOKEN_CEILING_EXCEEDED},id) WHERE kind='model-result';
    CREATE INDEX IF NOT EXISTS records_task_json_identity
      ON records(id,json_extract(json,'$.id')) WHERE kind='task';
  `);
}
