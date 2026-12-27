import type { UserMessageRecord, UserRunRecord } from '../../contracts/src/user-task.js';
import {
  inspectTextToolEnvelope,
  type TextToolEnvelope,
} from '../../contracts/src/text-tool-envelope.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { unexecutedToolMessage } from './text-tool-proposal.js';
import { publicSessionMessagesSql } from './session-public-history.js';
import { publicReplyFrame } from '../../contracts/src/public-reply-frame.js';

type Reader = Pick<ArtifactStore, 'readRange'> | Pick<ArtifactStore, 'read'>;
type Inspected = { hash: string; envelope: TextToolEnvelope };
type Message = Pick<UserMessageRecord, 'role'> &
  Partial<Pick<UserMessageRecord, 'kind' | 'turnId' | 'operationId' | 'artifactHash'>>;

/** Older text-only runs sometimes committed the model's tool request as an answer. */
export class HistoricalToolOutcome {
  private readonly checked = new Map<string, boolean>();
  private readonly replies = new Map<string, { hash: string; text: string }>();
  constructor(
    private readonly store: Pick<Store, 'db'>,
    private readonly artifacts: Reader,
    private readonly taskId: string,
  ) {}

  private readText(hash: string): string {
    if ('read' in this.artifacts) return this.artifacts.read(hash).toString('utf8');
    const { bytes, size } = this.artifacts.readRange(hash, 0, 8192);
    return (bytes.length === size ? bytes : this.artifacts.readRange(hash, 0, size).bytes).toString(
      'utf8',
    );
  }

  unexecuted(turnId: string, operationId: string, inspected?: Inspected): boolean {
    const key = JSON.stringify([turnId, operationId]);
    const known = this.checked.get(key);
    if (known !== undefined) return known;
    const row = this.store.db
      .prepare(
        `
      SELECT json_extract(turn.json,'$.responseArtifactHash') AS hash,
        json_type(model.json,'$.request.native')='object' AS native,
        json_extract(result.json,'$.nativeCompletionHash') AS completionHash FROM records AS turn
      JOIN records AS model ON model.kind='model-execution' AND model.id=@operationId
      LEFT JOIN records AS result ON result.kind='model-result' AND result.id=@operationId
        AND json_extract(result.json,'$.taskId')=@taskId
      WHERE turn.kind='user-turn' AND turn.id=@turnId AND json_extract(turn.json,'$.id')=turn.id
        AND json_extract(turn.json,'$.taskId')=@taskId AND json_extract(turn.json,'$.operationId')=@operationId
        AND json_type(turn.json,'$.proposalKind')='null' AND json_type(turn.json,'$.responseArtifactHash')='text'
        AND json_extract(model.json,'$.taskId')=@taskId AND json_extract(model.json,'$.operationId')=@operationId
        AND (json_extract(model.json,'$.turnId') IS NULL OR json_extract(model.json,'$.turnId')=@turnId)
        AND json_type(model.json,'$.request')='object'
        AND NOT EXISTS (SELECT 1 FROM records AS tool WHERE tool.kind='user-tool-request'
          AND json_extract(tool.json,'$.taskId')=@taskId AND json_extract(tool.json,'$.sourceTurnId')=@turnId
          AND json_extract(tool.json,'$.id')=tool.id)`,
      )
      .get({ turnId, operationId, taskId: this.taskId }) as
      { hash: string; native: number | null; completionHash: string | null } | undefined;
    const text = row && inspected?.hash !== row.hash ? this.readText(row.hash) : undefined;
    const envelope =
      row && (inspected?.hash === row.hash ? inspected.envelope : inspectTextToolEnvelope(text!));
    if (row && !row.native && !row.completionHash && !envelope && text) {
      const frame = publicReplyFrame(text);
      if (frame)
        this.replies.set(key, {
          hash: row.hash,
          text: frame.kind === 'public' ? frame.message : '这次没有收到可显示的答复。',
        });
    }
    let invalid = !!envelope && (!row?.native || !!envelope.commentary);
    if (invalid && row?.native && row.completionHash) {
      const completion = JSON.parse(this.readText(row.completionHash));
      invalid = Array.isArray(completion?.calls) && completion.calls.length === 0;
    }
    this.checked.set(key, invalid);
    return invalid;
  }

  message(row: Message, inspected?: Inspected): string | undefined {
    if (row.role !== 'assistant' || !row.turnId || !row.operationId) return;
    if (row.kind === 'answer') {
      if (this.unexecuted(row.turnId, row.operationId, inspected)) return unexecutedToolMessage;
      const reply = this.replies.get(JSON.stringify([row.turnId, row.operationId]));
      if (reply && row.artifactHash === reply.hash) return reply.text;
      return;
    }
    if (row.kind !== 'tool' || !row.artifactHash) return;

    // Older native calls sometimes stored a text copy as their public note.
    // Forks convert these notes into ordinary answers, so project them before
    // copying and derive the count only from the original native call receipt.
    const source = this.store.db
      .prepare(
        `SELECT json_extract(result.json,'$.nativeCompletionHash') AS hash FROM records AS result
      JOIN records AS turn ON turn.kind='user-turn' AND turn.id=@turnId
        AND json_extract(turn.json,'$.taskId')=@taskId AND json_extract(turn.json,'$.id')=turn.id
        AND json_extract(turn.json,'$.operationId')=@operationId AND json_extract(turn.json,'$.proposalKind')='tool'
      WHERE result.kind='model-result' AND result.id=@operationId
        AND json_extract(result.json,'$.taskId')=@taskId AND json_type(result.json,'$.nativeCompletionHash')='text'`,
      )
      .get({ turnId: row.turnId, operationId: row.operationId, taskId: this.taskId }) as
      { hash: string } | undefined;
    if (!source) return;
    const envelope =
      inspected?.hash === row.artifactHash
        ? inspected.envelope
        : inspectTextToolEnvelope(this.readText(row.artifactHash));
    if (!envelope) return;
    const completion = JSON.parse(this.readText(source.hash));
    if (Array.isArray(completion?.calls) && completion.calls.length)
      return envelope.commentary || 'Requested ' + completion.calls.length + ' tool operation(s).';
  }

  presentation(row: Message) {
    const text = this.message(row);
    if (text)
      return {
        text,
        invalid: row.kind === 'answer' && this.unexecuted(row.turnId!, row.operationId!),
      };
  }

  /** Keep model history and paged recall on the same projected content hash. */
  context(rows: UserMessageRecord[], artifacts: Pick<ArtifactStore, 'put'>): UserMessageRecord[] {
    return rows.map((row) => {
      const replacement = this.presentation(row);
      return replacement
        ? {
            ...row,
            kind: replacement.invalid ? 'invalid' : row.kind,
            artifactHash: artifacts.put(replacement.text).hash,
          }
        : row;
    });
  }

  run(run: UserRunRecord): UserRunRecord {
    if (run.taskId !== this.taskId || run.reason !== 'DELIVERED' || run.state !== 'STOPPED')
      return run;
    const last = this.store.db
      .prepare(
        `
      SELECT id, json_extract(json,'$.operationId') AS operationId FROM records INDEXED BY records_user_turn_run
      WHERE kind='user-turn' AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.runId')=?
        AND json_extract(json,'$.id')=id ORDER BY json_extract(json,'$.ordinal') DESC,id DESC LIMIT 1`,
      )
      .get(this.taskId, run.id) as { id: string; operationId: string } | undefined;
    if (!last || !this.unexecuted(last.id, last.operationId)) return run;
    const answer = this.store.db
      .prepare(
        `SELECT 1 ${publicSessionMessagesSql}
      AND json_extract(message.json,'$.taskId')=? AND json_extract(message.json,'$.turnId')=?
      AND json_extract(message.json,'$.operationId')=? AND json_extract(message.json,'$.role')='assistant'
      AND json_extract(message.json,'$.kind')='answer' LIMIT 1`,
      )
      .get(this.taskId, last.id, last.operationId);
    return answer ? { ...run, reason: 'MODEL_TOOL_PROTOCOL_ERROR' } : run;
  }
}
