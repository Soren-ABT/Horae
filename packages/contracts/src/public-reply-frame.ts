import { hasDuplicateJsonKeys } from './json-member-keys.js';
import { JsonRootBoundary } from './text-tool-envelope.js';
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// A text model may continue copying its input packet until the output cap.
// Prove the directory is a whole first member, followed by a second host
// field. A key in a quoted string, nested example or larger document is data.
function copiedDirectory(text: string) {
  const body = text.replace(/^\x60{3}(?:json)?[ \t]*\r?\n\s*/i, '').trimEnd();
  const open = /^\{\s*"agentMd"\s*:\s*(?=\{)/.exec(body);
  if (!open) return false;
  const rest = body.slice(open[0].length);
  const first = new JsonRootBoundary();
  first.push(rest);
  if (!first.end || !/^\s*,\s*"availableToolCallSchema"\s*:\s*\{/.test(rest.slice(first.end)))
    return false;
  const whole = new JsonRootBoundary();
  whole.push(body);
  if (whole.end && !/^(?:\s*\x60{3})?\s*$/.test(body.slice(whole.end))) return false;
  try {
    const section = JSON.parse(rest.slice(0, first.end));
    return Array.isArray(section?.directory) && Number.isSafeInteger(section.referenceCount);
  } catch {
    return false;
  }
}

// Presentation only. A fenced example in a larger document, an arbitrary
// JSON result, or an actual tool proposal never qualifies for this path.
export function publicReplyFrame(text: string) {
  if (text.length > 1_048_576) return;
  const original = text.trim();
  if (text.includes('"agentMd"') && copiedDirectory(original)) return { kind: 'echo' as const };
  if (!text.includes('"frontier"') && !text.includes('"proposal"')) return;
  const block = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\x60{3}$/i.exec(original);
  const body = (block?.[1] ?? original).trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return;
  try {
    const value: unknown = JSON.parse(body);
    if (!object(value)) return;
    if (Object.keys(value).length === 1 && object(value.proposal)) {
      const { rootAuthority: root, activeUser: active } = value.proposal;
      if (
        object(root) &&
        object(active) &&
        typeof root.goal === 'string' &&
        Array.isArray(root.hardConstraints) &&
        Array.isArray(root.acceptanceCriteria) &&
        typeof active.goal === 'string' &&
        Array.isArray(active.hardConstraints) &&
        Array.isArray(active.acceptanceCriteria) &&
        !hasDuplicateJsonKeys(body)
      )
        return { kind: 'echo' as const };
      return;
    }
    if (
      value.version !== 1 ||
      typeof value.kind !== 'string' ||
      !['candidate', 'needs_input', 'progress', 'proposal', 'answer', 'final'].includes(
        value.kind,
      ) ||
      typeof value.message !== 'string' ||
      !value.message.trim() ||
      !object(value.frontier) ||
      hasDuplicateJsonKeys(body)
    )
      return;
    return { kind: 'public' as const, value, body, fenced: !!block, message: value.message };
  } catch {
    return;
  }
}
