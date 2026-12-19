import { inspectTextToolEnvelope, JsonRootBoundary } from './text-tool-envelope.js';

/** Once public prose has been emitted, a matching tool suffix can still follow it. */
export class TextToolSuffixStream {
  private prefix = '';
  private pending = '';
  private plain = false;
  private root = -1;
  private fence = false;
  private readonly boundary = new JsonRootBoundary();
  private marker = false;
  private lineStart = true;
  private inlineOpening = '';
  private oversizedProtocol = false;

  get recognized() {
    return this.marker;
  }

  push(delta: string): string {
    if (this.oversizedProtocol) return '';
    if (this.plain) return delta;
    let visible = '';
    if (!this.pending) {
      if (this.inlineOpening) {
        if (!/\S/.test(delta) && this.inlineOpening.length + delta.length < 1024 * 1024) {
          this.inlineOpening += delta;
          return '';
        }
        delta = this.inlineOpening + delta;
        this.inlineOpening = '';
      }
      const start = this.suffixStart(delta);
      visible = start < 0 ? delta : delta.slice(0, start);
      this.prefix += visible;
      if (this.prefix.length + this.inlineOpening.length > 1024 * 1024) {
        this.plain = true;
        this.inlineOpening = this.prefix = '';
        return delta;
      }
      if (start < 0 || this.inlineOpening) return visible;
      delta = delta.slice(start);
      if (!this.prefix.trim()) {
        this.plain = true;
        return visible + delta;
      }
    }
    const rootKnown = this.root >= 0;
    this.pending += delta;
    if (this.pending.length > 1024 * 1024) {
      if (!this.marker && !inspectTextToolEnvelope(this.prefix + this.pending))
        return visible + this.release();
      // The evidence collector cannot settle an over-limit reply; keep its protocol suffix private.
      this.pending = this.prefix = '';
      this.oversizedProtocol = true;
      this.marker = false;
      return visible;
    }
    if (this.root < 0) {
      this.fence = this.pending[0] === '\x60';
      if (!this.fence) this.root = 0;
      else {
        const firstLine = this.pending.indexOf('\n');
        if (firstLine < 0) {
          return /^\x60{1,3}(?:j(?:s(?:o(?:n)?)?)?)?[ \t]*\r?$/i.test(this.pending)
            ? visible
            : visible + this.release();
        }
        if (!/^\x60{3}(?:json)?[ \t]*\r?$/i.test(this.pending.slice(0, firstLine)))
          return visible + this.release();
        const body = this.pending.slice(firstLine + 1);
        const brace = body.search(/\S/);
        if (brace < 0) return visible;
        if (body[brace] !== '{') return visible + this.release();
        this.root = firstLine + 1 + brace;
      }
    }
    if (!this.boundary.end) {
      this.boundary.push(rootKnown ? delta : this.pending.slice(this.root));
      if (!this.boundary.end) {
        // Invalid and ordinary objects are restored intact when their structure is known.
        return visible;
      }
      const body = this.pending.slice(this.root, this.root + this.boundary.end);
      this.marker = !!inspectTextToolEnvelope(this.prefix + body);
      if (!this.marker) return visible + this.release();
    }
    // Once a protocol object has been seen, a trailing newline could start
    // either a public explanation or a second protocol object. Decide only
    // when the complete reply is available, never flash its arguments.
    return visible;
  }

  private suffixStart(text: string): number {
    const member = /\s*("|$)/y;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (this.lineStart && (c === '{' || c === '\x60')) return i;
      // Hold the brace across fragments until the first member starts.
      // Ordinary prose and LaTeX braces must not disable the later suffix check.
      if (c === '{' && /\S/.test(i ? text[i - 1]! : this.prefix.slice(-1))) {
        member.lastIndex = i + 1;
        const match = member.exec(text);
        if (match) {
          if (!match[1]) this.inlineOpening = text.slice(i);
          return i;
        }
      }
      if (c === '\n') this.lineStart = true;
      else if (c !== ' ' && c !== '\t' && c !== '\r') this.lineStart = false;
    }
    return -1;
  }

  finish(): string {
    if (this.inlineOpening) {
      const opening = this.inlineOpening;
      this.inlineOpening = '';
      return opening;
    }
    if (this.plain || !this.pending) return '';
    this.marker = !!inspectTextToolEnvelope(this.prefix + this.pending);
    return this.marker ? '' : this.release();
  }

  private release(): string {
    const value = this.pending;
    this.pending = this.prefix = '';
    this.marker = false;
    this.plain = true;
    return value;
  }
}
