import { WorkProposalSchema } from './user-task-proposal.js';
import { inspectTextToolEnvelope, isMisplacedNativeToolText } from './text-tool-envelope.js';
import { TextToolSuffixStream } from './text-tool-suffix-stream.js';
import { publicReplyFrame } from './public-reply-frame.js';

const proposalKeys = new Set(Object.keys(WorkProposalSchema.shape));
proposalKeys.add('toolCall');
proposalKeys.add('proposal');
proposalKeys.add('agentMd');
const prefixLimit = 1024 * 1024;

/** Maps provider text onto the public reply. Ordinary Markdown passes through immediately.
 * For a root work proposal, only its top-level message belongs in the transcript. */
export class AnswerTextStream {
  private mode: 'undecided' | 'object' | 'plain' | 'proposal' = 'undecided';
  private original = '';
  private depth = 0;
  private nextKey = true;
  private key = '';
  private token: 'key' | 'kind' | 'message' | 'other' | null = null;
  private value = '';
  private escape = '';
  private message = '';
  private replyKind: 'message' | 'control' | undefined;
  private showMessage = false;
  private opening: string | undefined = '';
  private fence = '';
  private complete = false;
  private alias = false;
  private heldPacket = false;
  private tool = false;
  private oversized = false;
  private toolKind = false;
  private toolObject = false;
  private protocolVersion = false;
  private readingVersion: string | undefined;
  private readonly rootKeys = new Set<string>();
  private suffix?: TextToolSuffixStream;

  constructor(
    private readonly literalDialogueRequests = false,
    private readonly nativeTools = false,
  ) {}

  get preparingTool(): boolean {
    return !this.nativeTools && (this.tool || this.suffix?.recognized === true);
  }

  push(delta: string): string {
    if (this.complete) return '';
    if (this.opening !== undefined) {
      const input = this.opening + delta;
      const first = input.trimStart();
      // Hold only a possible opening delimiter. A code fence in ordinary Markdown
      // belongs to the caller and is released as soon as its language is known.
      if (
        input.length < 256 &&
        (!first ||
          (!first.includes('\n') &&
            /^(?:`{1,2}|```(?:j(?:s(?:o(?:n)?)?)?)?[ \t]*\r?)$/i.test(first)))
      ) {
        this.opening = input;
        return '';
      }
      this.opening = undefined;
      const fence = /^\s*```(?:json)?[ \t]*\r?\n/i.exec(input);
      if (fence) this.fence = fence[0];
      delta = fence ? input.slice(fence[0].length) : input;
    }
    if (this.mode === 'plain') return this.suffix ? this.suffix.push(delta) : delta;
    if (this.mode === 'undecided') {
      const first = delta.trimStart()[0];
      if (first && first !== '{') {
        const start = this.plain() + delta;
        this.suffix = new TextToolSuffixStream();
        return this.suffix.push(start);
      }
    }
    const remaining = prefixLimit - this.original.length;
    const overflow = this.mode === 'proposal' ? '' : delta.slice(remaining);
    if (this.mode !== 'proposal') this.original += delta.slice(0, remaining);
    if (overflow) this.oversized = true;
    if (this.heldPacket) return this.oversized ? this.plain() + overflow : '';
    if (this.tool) return '';
    if (this.mode === 'undecided') {
      const first = delta.trimStart()[0];
      if (!first) return this.original.length === prefixLimit ? this.plain() + overflow : '';
      this.mode = 'object';
    }
    let visible = '';
    for (const c of delta) {
      if (this.tool) return visible;
      if (this.readingVersion !== undefined) {
        if (c === ',' || c === '}') {
          this.protocolVersion = Number(this.readingVersion) === 1;
          this.readingVersion = undefined;
          visible += this.recognizeMessage();
        } else if (this.readingVersion.length < 32) this.readingVersion += c;
      }
      if (this.token) {
        if (!this.escape && c === '"') {
          if (this.token === 'key') {
            this.key = this.value;
            if (proposalKeys.has(this.key)) this.rootKeys.add(this.key);
            if (
              !this.nativeTools &&
              this.mode === 'object' &&
              this.key === 'availableToolCallSchema' &&
              this.rootKeys.has('agentMd') &&
              !this.oversized
            ) {
              this.heldPacket = true;
              return '';
            }
          } else if (this.token === 'kind') {
            if (this.literalDialogueRequests && this.value === 'request_reasoning')
              return this.plain() + overflow;
            this.toolKind = this.value === 'tool';
            if (['candidate', 'progress', 'needs_input', 'review'].includes(this.value))
              this.replyKind = 'message';
            else if (!this.nativeTools && ['answer', 'proposal', 'final'].includes(this.value)) {
              this.alias = true;
              this.replyKind = 'message';
            } else if (['recall', 'cluster'].includes(this.value)) this.replyKind = 'control';
            else if (this.value === 'request_reasoning') {
              this.mode = 'proposal';
              this.original = '';
            } else if (this.toolKind) this.replyKind = undefined;
            else return this.plain() + overflow;
          }
          this.token = null;
          this.value = '';
          this.recognizeTool();
          visible += this.recognizeMessage();
          continue;
        }
        let decoded = c;
        if (this.escape) {
          this.escape += c;
          if (this.escape.startsWith('\\u') && this.escape.length < 6) continue;
          try {
            decoded = JSON.parse('"' + this.escape + '"');
          } catch {
            decoded = this.escape;
          }
          this.escape = '';
        } else if (c === '\\') {
          this.escape = c;
          continue;
        }
        if ((this.token === 'key' || this.token === 'kind') && this.value.length < 128)
          this.value += decoded;
        if (this.token === 'message') {
          if (this.showMessage) visible += decoded;
          else if (this.mode !== 'proposal' && this.message.length < prefixLimit)
            this.message += decoded;
        }
      } else if (c === '"') {
        this.token =
          this.depth !== 1
            ? 'other'
            : this.nextKey
              ? 'key'
              : this.key === 'message' || this.key === 'kind'
                ? this.key
                : 'other';
      } else if (c === '{' || c === '[') {
        if (c === '{' && this.depth === 1 && this.key === 'tool' && !this.nextKey)
          this.toolObject = true;
        this.depth++;
        this.recognizeTool();
      } else if (c === '}' || c === ']') {
        this.recognizeTool();
        if (this.tool) return visible;
        this.depth--;
        if (this.depth === 0 && this.mode === 'proposal') {
          this.complete = true;
          break;
        }
        if (this.depth === 0 && this.mode !== 'proposal') {
          if (this.holdPacket()) {
            this.heldPacket = true;
            return '';
          }
          return this.plain() + overflow;
        }
      } else if (this.depth === 1 && (c === ':' || c === ',')) {
        this.nextKey = c === ',';
        if (c === ':' && this.key === 'version') this.readingVersion = '';
      } else if (this.depth === 1 && this.nextKey && !/\s/u.test(c) && this.mode !== 'proposal') {
        return this.plain() + overflow;
      }
    }
    if (!this.tool && this.mode === 'object' && this.original.length === prefixLimit)
      return this.plain() + overflow;
    return visible;
  }

  private holdPacket() {
    return (
      !this.nativeTools &&
      !this.oversized &&
      (this.rootKeys.has('proposal') || (this.toolObject && this.rootKeys.has('frontier')))
    );
  }

  private recognizeMessage(): string {
    // A bare "kind":"candidate" or "kind":"review" is ordinary user data.
    if (
      !this.replyKind ||
      this.mode !== 'object' ||
      (this.alias && (!this.protocolVersion || !this.rootKeys.has('frontier'))) ||
      (!this.protocolVersion && !this.rootKeys.has('frontier'))
    )
      return '';
    this.mode = 'proposal';
    this.showMessage = this.replyKind === 'message';
    this.original = '';
    const text = this.message;
    this.message = '';
    return this.showMessage ? text : '';
  }

  private recognizeTool(): void {
    if (!this.toolKind || !this.protocolVersion || this.mode !== 'object') return;
    if (
      !this.rootKeys.has('frontier') &&
      !(
        this.rootKeys.has('message') &&
        (this.toolObject || this.rootKeys.has('toolCall') || this.rootKeys.has('toolBatch'))
      )
    )
      return;
    this.tool = true;
  }

  finish(hasNativeCall = false): string {
    if (this.heldPacket && publicReplyFrame(this.fence + this.original)?.kind === 'echo') {
      this.original = this.fence = '';
      this.complete = true;
      return '';
    }
    if (this.tool) {
      // An actual native call may arrive after the last text chunk. Keep
      // root copies private until the terminal distinguishes them from examples.
      const text = this.fence + this.original;
      this.original = this.fence = '';
      if (this.oversized || hasNativeCall) return '';
      return this.isProtocol(text) ? '' : text;
    }
    if (this.suffix) return this.suffix.finish();
    if (this.opening !== undefined) {
      const pending = this.opening;
      this.opening = undefined;
      return pending;
    }
    // A final numeric field may never receive a delimiter. Recheck the
    // buffered root before restoring an unfinished JSON example as prose.
    if (this.mode === 'object' && this.isProtocol(this.fence + this.original, hasNativeCall)) {
      this.original = this.fence = '';
      return '';
    }
    return this.mode === 'proposal' ? '' : this.plain();
  }

  private isProtocol(text: string, hasNativeCall = false): boolean {
    return this.nativeTools && !hasNativeCall
      ? isMisplacedNativeToolText(text)
      : !!inspectTextToolEnvelope(text);
  }

  private plain(): string {
    this.mode = 'plain';
    const text = this.fence + this.original;
    this.fence = '';
    this.original = this.message = this.value = '';
    return text;
  }
}
