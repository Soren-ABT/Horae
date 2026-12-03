import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  AdoptUserReasoningInputSchema,
  GetUserReasoningInputSchema,
  type UserReasoningView,
} from '../../contracts/src/reasoning-assist.js';
import type {
  GetUserReasoningChangesInputSchema,
  UserReasoningChanges,
} from '../../contracts/src/reasoning-view-read.js';
import {
  ReasoningViewPageBytes,
  type ReasoningViewMethod,
  type ReasoningViewPage,
  type ReasoningViewReply,
} from './reasoning-view-pages.js';

type Transport = { request<T>(method: string, params?: unknown): Promise<T> };
type Input = z.input<typeof GetUserReasoningChangesInputSchema>;
type ViewMethod = z.infer<typeof ReasoningViewMethod>;
const ViewAddress = GetUserReasoningInputSchema.strip();

async function assemble(
  transport: Transport,
  first: ReasoningViewPage,
): Promise<UserReasoningChanges> {
  const { transferId, taskId, workUnitId, digest, totalBytes } = first;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= ReasoningViewPageBytes)
    throw new Error('REASONING_VIEW_LENGTH');
  const data = Buffer.allocUnsafe(totalBytes);
  let page = first,
    offset = 0;
  for (;;) {
    if (
      page.kind !== 'PAGE' ||
      page.transferId !== transferId ||
      page.taskId !== taskId ||
      page.workUnitId !== workUnitId ||
      page.digest !== digest ||
      page.totalBytes !== totalBytes ||
      page.offset !== offset
    )
      throw new Error('REASONING_VIEW_MISMATCH');
    const bytes = Buffer.from(page.base64, 'base64');
    if (bytes.length !== Math.min(ReasoningViewPageBytes, totalBytes - offset))
      throw new Error('REASONING_VIEW_INCOMPLETE');
    offset += bytes.copy(data, offset);
    if (offset === totalBytes) break;
    page = await transport.request<ReasoningViewPage>('desktop.readReasoningViewPage', {
      transferId,
      taskId,
      workUnitId,
      offset,
    });
  }
  if (createHash('sha256').update(data).digest('hex') !== digest)
    throw new Error('REASONING_VIEW_MISMATCH');
  const view = JSON.parse(data.toString('utf8')) as UserReasoningView;
  if (view.unit.taskId !== taskId || view.unit.workUnitId !== workUnitId)
    throw new Error('REASONING_VIEW_MISMATCH');
  return { digest, view };
}

export function reasoningViewReader(transport: Transport) {
  async function open(
    method: ViewMethod,
    input: unknown,
    knownDigest?: string,
  ): Promise<UserReasoningChanges> {
    const adoption =
      method === 'desktop.adoptUserReasoning'
        ? AdoptUserReasoningInputSchema.parse(input)
        : undefined;
    const address = adoption
      ? { taskId: adoption.taskId, workUnitId: undefined }
      : ViewAddress.parse(input);
    let workUnitId = address.workUnitId;
    const bindAddress = (value: z.infer<typeof ViewAddress>) => {
      if (
        value.taskId !== address.taskId ||
        (workUnitId !== undefined && value.workUnitId !== workUnitId)
      )
        throw new Error('REASONING_VIEW_MISMATCH');
      workUnitId = value.workUnitId;
    };
    const first = await transport.request<ReasoningViewReply>('desktop.openReasoningView', {
      method,
      input,
      ...(knownDigest ? { knownDigest } : {}),
    });
    const decode = async (reply: ReasoningViewReply): Promise<UserReasoningChanges> => {
      if (reply.kind === 'PAGE') {
        bindAddress(reply);
        return assemble(transport, reply);
      }
      if (!reply.view && (!knownDigest || reply.digest !== knownDigest))
        throw new Error('REASONING_VIEW_MISMATCH');
      if (reply.view) bindAddress(reply.view.unit);
      return { digest: reply.digest, view: reply.view };
    };
    let result: UserReasoningChanges;
    try {
      result = await decode(first);
    } catch (error) {
      if (
        first.kind !== 'PAGE' ||
        !(
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'REASONING_VIEW_EXPIRED'
        )
      )
        throw error;
      // The actor has committed the original command. Recover only the bound work unit.
      const again = await transport.request<ReasoningViewReply>('desktop.openReasoningView', {
        method: 'desktop.getUserReasoning',
        input: { taskId: address.taskId, workUnitId: first.workUnitId },
      });
      result = await decode(again);
    }
    if (
      adoption &&
      !result.view?.handoffs.some(
        (handoff) =>
          handoff.id === adoption.handoffId &&
          handoff.taskId === adoption.taskId &&
          handoff.workUnitId === workUnitId,
      )
    )
      throw new Error('REASONING_VIEW_MISMATCH');
    return result;
  }
  return {
    changes: ({ knownDigest, ...input }: Input) =>
      open('desktop.getUserReasoning', input, knownDigest),
    async invoke(method: ViewMethod, input: unknown) {
      const result = await open(method, input);
      if (!result.view) throw new Error('REASONING_VIEW_INCOMPLETE');
      return result.view;
    },
  };
}
