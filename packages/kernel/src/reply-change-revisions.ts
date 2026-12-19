import type { UserMessageRecord, UserToolRequest } from '../../contracts/src/user-task.js';
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';

/** A public reply may require several model turns, each producing its own tool receipt. */
export function replyEditRevisions(
  messages: readonly Pick<
    UserMessageRecord,
    'id' | 'turnId' | 'role' | 'kind' | 'internal' | 'reasoningWorkUnitId'
  >[],
  requests: readonly (Pick<UserToolRequest, 'sourceTurnId' | 'state' | 'resultArtifactHash'> & {
    call: { name: UserToolRequest['call']['name'] };
  })[],
  messageIds: readonly string[],
  read: (hash: string) => Buffer,
): Map<string, string> {
  const wanted = new Set(messageIds);
  const owners = new Map<string, string>();
  let turns: string[] = [];
  let anchor: string | undefined;
  function finish() {
    if (anchor && wanted.has(anchor)) {
      for (const turn of turns) owners.set(turn, anchor);
    }
    turns = [];
    anchor = undefined;
  }
  for (const message of messages) {
    if (message.internal || message.reasoningWorkUnitId) continue;
    if (message.role === 'user') {
      finish();
      continue;
    }
    if (message.role !== 'assistant' || !message.turnId) continue;
    if (message.kind === 'tool') {
      turns.push(message.turnId);
      anchor = message.id;
    } else if (['answer', 'candidate', 'needs_input'].includes(message.kind)) {
      anchor = message.id;
      finish();
    }
  }
  finish();
  const revisions = new Map<string, string>();
  for (const request of requests) {
    const owner = owners.get(request.sourceTurnId);
    if (
      !owner ||
      request.call.name !== 'workspace.edit' ||
      request.state !== 'SUCCEEDED' ||
      !request.resultArtifactHash
    )
      continue;
    try {
      const result = WorkspaceToolResultSchema.parse(
        JSON.parse(read(request.resultArtifactHash).toString('utf8')),
      );
      if (result.status === 'OK' && result.payload.kind === 'edit')
        revisions.set(result.payload.nextRevisionHash, owner);
    } catch {
      // Imported or expired receipts cannot establish ownership of a revision.
    }
  }
  return revisions;
}
