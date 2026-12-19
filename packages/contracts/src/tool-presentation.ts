import { ACTIVITY_LIMITS, type ActivityKind } from './activity.js';

/**
 * How one tool call is described, derived only from the recorded call.
 *
 * This projection is shared by the kernel and the desktop renderer. The kernel
 * uses it for the live activity feed and for the rows rebuilt from the store
 * after a restart; the renderer uses it for the proposal card that appears
 * before the call is released. One function, one answer, so a proposal and its
 * eventual receipt cannot describe the same call two ways.
 *
 * It deliberately takes the call and nothing else — no clock, no session state,
 * no renderer preference. The wording still belongs to the renderer; this is
 * the stable shape it words.
 */

export interface ToolCallPresentation {
  /** The capability name, e.g. `workspace.edit`. */
  readonly tool: string;
  readonly kind: ActivityKind;
  /** Command line, file path, query or URL — never a synthesized summary. */
  readonly target: string | null;
}

export interface PresentableCall {
  name: string;
  /** Accepted as `unknown`: call records are unions with different argument shapes. */
  arguments?: unknown;
}

/**
 * The one place a capability name becomes a row kind.
 *
 * Kept as a rule rather than a table: the three special cases are properties of
 * the call shape, and every future tool inherits `tool` unless it is one of them.
 */
export function activityKindFor(tool: string): ActivityKind {
  if (tool === 'workspace.edit') return 'file-edit';
  if (tool === 'workspace.run' || tool === 'objects.transform') return 'command';
  if (tool.endsWith('.search')) return 'search';
  return 'tool';
}

function clip(value: string): string {
  return value.slice(0, ACTIVITY_LIMITS.target);
}

function argumentRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `workspace.run` carries an argv; everything else carries a path or a query. */
function targetOf(call: PresentableCall): string | null {
  const args = argumentRecord(call.arguments);
  if (call.name === 'workspace.run') {
    const argv = args.argv;
    if (Array.isArray(argv) && argv.every((item) => typeof item === 'string'))
      return clip((argv as string[]).join(' '));
    return null;
  }
  if (call.name === 'browser.control') {
    if (args.command === 'wait') {
      const condition = argumentRecord(args.condition);
      const target = condition.url ?? condition.text ?? condition.name ?? condition.role;
      if (typeof target === 'string' && target.length) return clip(target);
    }
    if (typeof args.url === 'string') return clip(args.url);
    if (typeof args.tabId === 'string') return clip(args.tabId);
  }
  if (typeof args.path === 'string') return clip(args.path);
  if (typeof args.query === 'string') return clip(args.query);
  if (Array.isArray(args.edits)) {
    const paths = args.edits
      .map((edit) => (edit as { path?: unknown } | null)?.path)
      .filter((path): path is string => typeof path === 'string');
    if (paths.length > 0) return clip(paths.join(', '));
  }
  return null;
}

export function presentToolCall(call: PresentableCall): ToolCallPresentation {
  return { tool: call.name, kind: activityKindFor(call.name), target: targetOf(call) };
}
