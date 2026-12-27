import { hasDuplicateJsonKeys } from './json-member-keys.js';

function toolEnvelope(object: unknown): object is Record<string, unknown> {
  if (
    !object ||
    typeof object !== 'object' ||
    !('version' in object) ||
    object.version !== 1 ||
    !('kind' in object) ||
    object.kind !== 'tool'
  )
    return false;
  return (
    'frontier' in object ||
    ('message' in object &&
      ('toolCall' in object ||
        'toolBatch' in object ||
        ('tool' in object && typeof object.tool === 'object')))
  );
}

export type TextToolEnvelope =
  | { kind: 'envelope'; commentary: string; value: Record<string, unknown> }
  | { kind: 'malformed'; commentary: string; ambiguous?: true; interruptedCall?: true };

// The same root boundary is used for completed replies and incrementally buffered suffixes.
export class JsonRootBoundary {
  private depth = 0;
  private quoted = false;
  private escaped = false;
  length = 0;
  end = 0;
  push(text: string): void {
    if (this.end) return;
    for (let index = 0; index < text.length; index++) {
      const c = text[index];
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (c === '\\') this.escaped = true;
        else if (c === '"') this.quoted = false;
      } else if (c === '"') this.quoted = true;
      else if (c === '{' || c === '[') this.depth++;
      else if ((c === '}' || c === ']') && --this.depth === 0) {
        this.end = this.length + index + 1;
        return;
      }
    }
    this.length += text.length;
  }
}

function matchesCommentary(prefix: string, message: unknown): boolean {
  return (
    !prefix || (typeof message === 'string' && prefix === message.trim().replaceAll('\r\n', '\n'))
  );
}

// Display and dispatch have different trust boundaries. A near repetition can
// identify a misplaced protocol object, but cannot authorize its execution.
function repeatedNarration(prefix: string, message: unknown) {
  if (!prefix || typeof message !== 'string') return false;
  const normalize = (s: string) => s.replace(/[\s\p{P}]/gu, '').toLowerCase();
  const a = normalize(prefix);
  const b = normalize(message);
  const shortest = Math.min(a.length, b.length);
  if (shortest < 2 || Math.abs(a.length - b.length) > 12) return false;
  let head = 0;
  while (head < Math.min(a.length, b.length) && a[head] === b[head]) head++;
  let tail = 0;
  while (tail + head < Math.min(a.length, b.length) && a.at(-tail - 1) === b.at(-tail - 1)) tail++;
  const longest = Math.max(a.length, b.length);
  // A one-character insertion is common even in a short CJK status line.
  return longest - head - tail <= 1 || (shortest >= 8 && head + tail >= longest * 0.84);
}

// Some text adapters emit another proposal after the first, with free text
// between the two. Never interpret this as a batch or publish the interlude.
function secondProposal(tail: string) {
  // A model may restart mid-line. Skip each whole root, so examples embedded
  // in an unrelated object or array are never treated as a second proposal.
  const start = /\{(?=\s*")|\[(?=\s*[\[{"\d\-tfn])/g;
  for (let match; (match = start.exec(tail));) {
    const next = tail.slice(match.index);
    const boundary = new JsonRootBoundary();
    boundary.push(next);
    if (!boundary.end) return next[0] === '{' && !!brokenToolEnvelope(next, true);
    start.lastIndex = match.index + boundary.end;
    if (next[0] !== '{') continue;
    const root = next.slice(0, boundary.end);
    try {
      if (toolEnvelope(JSON.parse(root))) return true;
    } catch {
      if (brokenToolEnvelope(root)) return true;
    }
  }
  return false;
}

function fields(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
// These shapes only request a fresh proposal. Missing tags, misplaced
// arguments or an independent preamble never enter dispatch.
function brokenRead(value: unknown) {
  if (!fields(value) || typeof value.message !== 'string' || !value.message.trim()) return false;
  const keys = Object.keys(value);
  if (value.version === 1 && value.kind === 'progress' && keys.length === 4) {
    const args = value['workspace.read'] ?? value['project.read'];
    return (
      fields(args) &&
      typeof args.path === 'string' &&
      Object.keys(args).every((k) => ['path', 'offsetBytes', 'maxBytes'].includes(k))
    );
  }
  if (!fields(value.tool) || !fields(value.frontier) || !fields(value.tool.arguments)) return false;
  return (
    (value.version === undefined || value.kind === undefined) &&
    (value.version === undefined || value.version === 1) &&
    (value.kind === undefined || value.kind === 'tool') &&
    keys.every((k) => ['message', 'tool', 'frontier', 'kind', 'version'].includes(k)) &&
    (value.tool.name === 'workspace.read' || value.tool.name === 'project.read') &&
    typeof value.tool.arguments.path === 'string' &&
    typeof value.frontier.summary === 'string' &&
    Array.isArray(value.frontier.nextSteps) &&
    Array.isArray(value.frontier.unresolved)
  );
}
function describesRead(prefix: string, value: Record<string, unknown>) {
  if (
    !prefix ||
    prefix.length > 400 ||
    !fields(value.tool) ||
    !fields(value.frontier) ||
    !fields(value.tool.arguments) ||
    typeof value.tool.arguments.path !== 'string' ||
    !['workspace.read', 'project.read'].includes(String(value.tool.name)) ||
    typeof value.message !== 'string'
  )
    return false;
  if (
    /示例|例如|演示|格式|假设|以下|如下|解释|不要|\b(?:example|sample|how to|explain|format|illustrate|hypothetical|tutorial)\b/iu.test(
      prefix,
    )
  )
    return false;
  return (
    /(?:我(?:将|会|正在|先)|正在|接下来)[^。！\n]{0,16}读取|\b(?:I will|I['’]ll|I am|I['’]m)\s+(?:first\s+)?read(?:ing)?\b/iu.test(
      prefix,
    ) && /读取|\bread(?:ing)?\b/iu.test(value.message)
  );
}

/** Only a complete root envelope or its own repeated public message may introduce an action. */
export function inspectTextToolEnvelope(text: string): TextToolEnvelope | undefined {
  if (!text.includes('"tool"') && !text.includes('\\u') && !text.includes('.read"')) return;
  const input = text.trim();
  // An inline object can be a misplaced wire copy. It can never be an action:
  // only the original line-delimited framing may authorize a text proposal.
  const marker = /(?:^|\n)[ \t]*[{\x60]|(?<=\S)(\{)(?=\s*")/u.exec(input);
  if (!marker) return;
  const inline = !!marker[1];
  const start = marker.index + marker[0].length - 1;
  const commentary = input.slice(0, start).trim().replaceAll('\r\n', '\n');
  if (commentary.length > 32768) return;
  let body = input.slice(start);
  let closed = true;
  const fenced = body.startsWith('`');
  if (fenced) {
    const open = /^\x60{3}(?:json)?[ \t]*\r?\n/i.exec(body);
    if (!open) return;
    body = body.slice(open[0].length).trimStart();
    const end = /\r?\n[ \t]*\x60{3}[ \t]*(?=\r?\n|$)/.exec(body);
    if (end && end.index + end[0].length !== body.length) return;
    closed = !!end;
    body = (end ? body.slice(0, end.index) : body).trimEnd();
  }
  if (!body.startsWith('{')) return;
  const boundary = new JsonRootBoundary();
  boundary.push(body);
  const tail = boundary.end ? body.slice(boundary.end).trim() : '';
  const multiple = !!tail && !fenced && secondProposal(tail);
  if (tail) {
    if (!multiple && (!fenced || closed || !/^`{1,2}$/.test(tail))) return;
    body = body.slice(0, boundary.end);
  }
  try {
    const value: unknown = JSON.parse(body);
    const duplicate = hasDuplicateJsonKeys(body);
    if (!toolEnvelope(value)) {
      // JSON.parse may have discarded the original kind or version.
      if (duplicate) return malformedEnvelope(body, commentary, fenced, inline);
      if (!commentary && closed && brokenRead(value))
        return { kind: 'malformed', commentary, interruptedCall: true };
      return;
    }
    if (!matchesCommentary(commentary, value.message)) {
      if (
        (!fenced && repeatedNarration(commentary, value.message)) ||
        describesRead(commentary, value)
      )
        return { kind: 'malformed', commentary, ambiguous: true };
      return;
    }
    if (inline || multiple) return { kind: 'malformed', commentary, ambiguous: true };
    return closed && !duplicate
      ? { kind: 'envelope', commentary, value }
      : { kind: 'malformed', commentary };
  } catch {
    return malformedEnvelope(body, commentary, fenced, inline);
  }
}

/** A missing native call is a protocol error. A standalone Markdown code
 * block without a corresponding call is documentation, even if it quotes a
 * complete proposal. A real call owns any such copy and keeps it private. */
export function isMisplacedNativeToolText(text: string): boolean {
  return !text.trimStart().startsWith('\x60\x60\x60') && !!inspectTextToolEnvelope(text);
}

function malformedEnvelope(
  body: string,
  commentary: string,
  fenced: boolean,
  inline: boolean,
): TextToolEnvelope | undefined {
  const broken = brokenToolEnvelope(body);
  if (
    broken &&
    (matchesCommentary(commentary, broken.message) ||
      (!fenced && repeatedNarration(commentary, broken.message)))
  )
    return {
      kind: 'malformed',
      commentary,
      ...(inline && { ambiguous: true as const }),
      ...(!fenced && broken.interruptedCall && { interruptedCall: true as const }),
    };
}

function readString(token: string | undefined): string | undefined {
  if (token === undefined) return;
  try {
    return JSON.parse(token);
  } catch {
    return;
  }
}

/** Read only root member names and protocol markers from broken JSON. Never repair its arguments. */
function brokenToolEnvelope(
  body: string,
  second = false,
): { message?: string; interruptedCall?: true } | undefined {
  let message: string | undefined;
  const openers: string[] = [];
  let mismatch = false;
  let kind = false,
    version = false,
    frontier = false,
    call = false;
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g;
  const colon = /\s*:/y,
    member = /\s*:\s*("(?:[^"\\]|\\[\s\S])*")/y,
    versionValue = /\s*:\s*1(?=\s*(?:[,}]|$))/y;
  for (const match of body.matchAll(tokens)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      openers.push(token);
    } else if (token === '}' || token === ']') {
      if (openers.pop() !== (token === '}' ? '{' : '[')) mismatch = true;
      if (openers.length === 0) break;
    } else if (openers.length === 1) {
      const end = match.index + token.length;
      colon.lastIndex = end;
      if (!colon.test(body)) continue;
      const key = readString(token);
      if (key === 'kind' || key === 'message') {
        member.lastIndex = end;
        const value = readString(member.exec(body)?.[1]);
        if (key === 'kind') kind ||= value === 'tool';
        else message = value;
      } else if (key === 'version') {
        versionValue.lastIndex = end;
        version ||= versionValue.test(body);
      } else if (key === 'frontier') frontier = true;
      else if (key === 'toolCall' || key === 'tool' || key === 'toolBatch') call = true;
    }
  }
  // A stream can stop before the last discriminator or its closing delimiter.
  // Missing fields only count for incomplete roots with distinctive metadata.
  // This path can suppress a broken proposal, never authorize an invocation.
  const interrupted =
    message !== undefined &&
    call &&
    ((openers.length > 0 && frontier && (kind || version)) || (mismatch && kind && version));
  return interrupted || (kind && version && (second || frontier || (message !== undefined && call)))
    ? message === undefined
      ? {}
      : { message, ...(interrupted && kind && version && { interruptedCall: true as const }) }
    : undefined;
}
