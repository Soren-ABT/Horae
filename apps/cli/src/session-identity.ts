import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HoraeError, IdentifierSchema } from '../../../packages/contracts/src/index.js';
import { HoraeApiError, type HoraeClient } from '../../../packages/sdk/src/index.js';

export async function resumedSession(api: HoraeClient, reference: string, signal: AbortSignal) {
  if (IdentifierSchema.safeParse(reference).success) {
    try {
      return await api.session(reference, signal);
    } catch (error) {
      if (!(error instanceof HoraeApiError) || error.code !== 'SESSION_NOT_FOUND') throw error;
    }
  }
  return api.sessionByName(reference, signal);
}

export function printSessionIds(input: {
  continue?: boolean;
  resume?: string;
  session?: string;
  'session-id'?: string;
  'fork-session'?: boolean;
}) {
  const { resume, session, 'session-id': destination } = input;
  if (input.continue && (resume !== undefined || session !== undefined))
    throw new Error('Choose --continue or an explicit session ID.');
  if (resume !== undefined && session !== undefined && resume !== session)
    throw new Error('--resume and --session must identify the same session.');
  if (destination !== undefined) {
    if (!z.uuid().safeParse(destination).success)
      throw new HoraeError('INVALID_SESSION_ID', 'Choose a valid UUID for --session-id.');
    if ((input.continue || resume !== undefined || session !== undefined) && !input['fork-session'])
      throw new Error('Use --fork-session to give a resumed conversation a new --session-id.');
  }
  return { source: resume ?? session, destination };
}

export const printForkRequestId = (id: string) =>
  'fork-' + createHash('sha256').update(id).digest('hex');

export async function forkForPrint(
  api: HoraeClient,
  sourceSessionId: string,
  requestId: string,
  fromHistory: boolean,
  signal: AbortSignal,
  destination?: string,
  title?: string,
) {
  const forkRequestId = printForkRequestId(requestId);
  const childId = destination ?? forkRequestId;
  if (fromHistory && sourceSessionId === childId) {
    // A retry of --continue may already see the child published to local history.
    const child = await api.session(childId, signal);
    if (!child.forkedFrom)
      throw new HoraeError('ID_CONFLICT', 'The saved session has no matching fork source.');
    sourceSessionId = child.forkedFrom.sessionId;
  }
  const { sessionId } = await api.fork(
    sourceSessionId,
    {
      requestId: forkRequestId,
      boundary: 'latest',
      ...(destination && { sessionId: destination }),
      ...(title !== undefined && { title }),
    },
    signal,
  );
  return { sessionId, sourceSessionId };
}
