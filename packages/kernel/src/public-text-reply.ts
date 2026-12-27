import { canonicalJson } from '../../contracts/src/index.js';
import type { publicReplyFrame } from '../../contracts/src/public-reply-frame.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';

// Text protocol only. A whole public reply may be fenced or omit empty
// bookkeeping lists. No action, goal update, approval, auxiliary field or
// text outside the single root object is eligible for this normalization.
export function publicTextReply(
  frame: Extract<ReturnType<typeof publicReplyFrame>, { kind: 'public' }>,
  canonical: string | null,
) {
  const { value, body, fenced } = frame;
  if (
    (!fenced && canonical === null) ||
    body.length > 65536 ||
    Object.keys(value).length !== 4 ||
    !['candidate', 'needs_input', 'progress'].includes(String(value.kind)) ||
    !value.frontier ||
    typeof value.frontier !== 'object' ||
    !('summary' in value.frontier) ||
    typeof value.frontier.summary !== 'string'
  )
    return;
  try {
    if (canonical !== null && canonical !== body && canonicalJson(value) !== canonical) return;
    const result = WorkProposalSchema.safeParse({
      ...value,
      frontier: { nextSteps: [], unresolved: [], ...value.frontier },
    });
    if (result.success) return result.data;
  } catch {
    // Let the standard parser decide whether the unmodified reply is valid.
  }
}
