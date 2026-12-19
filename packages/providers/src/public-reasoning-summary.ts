/** Explicitly published summaries only. The native continuation (thinking,
 * reasoning_content, reasoning_text, signatures, etc.) stays in the adapter. */
export const MAX_PUBLIC_REASONING_UNITS = 131_072;
type Frame = Record<string, unknown>;
function object(value: unknown): value is Frame {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function position(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function summaryText(part: unknown) {
  return object(part) && part.type === 'summary_text' && typeof part.text === 'string'
    ? part.text
    : undefined;
}

type Part = {
  output: number;
  index: number;
  text: string;
  rank: number;
  sequence?: number;
  frames?: Map<number, string>;
  reordered?: boolean;
};

type Output = {
  parts: Map<number, Part>;
  settled?: boolean;
  sequence?: number;
};

// Normal SSE is ordered. Only pay for sorting on a read following a late numbered frame.
function contents(part: Part) {
  if (part.reordered && part.frames) {
    part.text = [...part.frames]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join('');
    part.reordered = false;
  }
  return part.text;
}

export class PublicReasoningSummary {
  private readonly outputs = new Map<number, Output>();
  private units = 0;
  private clippedAt: string | undefined;
  private cached: string | undefined;
  private completed = false;

  get truncated() {
    return this.clippedAt !== undefined;
  }

  get value() {
    if (this.cached !== undefined) return this.cached || undefined;
    if (!this.outputs.size) return;
    const text = [...this.outputs.values()]
      .flatMap((item) => [...item.parts.values()])
      .sort((a, b) => a.output - b.output || a.index - b.index)
      .map((part) => contents(part).replace(/[\uD800-\uDFFF]/gu, ''))
      .join('\n\n');
    const limit = this.truncated ? MAX_PUBLIC_REASONING_UNITS - 1 : MAX_PUBLIC_REASONING_UNITS;
    const prefix = text
      .slice(0, limit)
      .replace(/[\uD800-\uDBFF]$/u, '')
      .trim();
    this.cached = prefix && this.truncated ? prefix + '…' : prefix;
    return this.cached || undefined;
  }

  private store(part: Part) {
    const item = this.outputs.get(part.output) ?? { parts: new Map<number, Part>() };
    item.parts.set(part.index, part);
    this.outputs.set(part.output, item);
  }

  // An authoritative snapshot can repair a clipped part. If more than one
  // part was lost, keep the warning until the provider supplies a complete response.
  private omit(key: string) {
    this.clippedAt = this.clippedAt && this.clippedAt !== key ? '*' : key;
  }

  // Deltas never flatten the whole summary. Incremental text and the paragraph
  // separators share one budget, independent of the assistant's answer.
  private append(output: number, index: number, text: string, sequence?: number, seed = false) {
    if (!text) return false;
    const key = output + ':' + index;
    const current = this.outputs.get(output)?.parts.get(index);
    if (
      current &&
      (seed || current.rank || (sequence !== undefined && current.frames?.has(sequence)))
    )
      return false;
    if (this.truncated) {
      this.omit(key);
      return false;
    }
    const gap = !current && this.units ? 2 : 0;
    const space = MAX_PUBLIC_REASONING_UNITS - this.units - gap;
    if (text.length > space) this.clippedAt = key;
    this.cached = undefined;
    if (space <= 0) return true;
    const next = text.slice(0, space);
    const part: Part = current ?? { output, index, text: '', rank: 0 };
    if (sequence !== undefined) {
      if (!part.frames) part.frames = new Map(part.text ? [[-1, part.text]] : []);
      if (sequence < (part.sequence ?? -1)) part.reordered = true;
      part.sequence = Math.max(part.sequence ?? -1, sequence);
      part.frames.set(sequence, next);
    } else if (part.frames && part.sequence !== undefined) {
      part.frames.set(part.sequence, part.frames.get(part.sequence)! + next);
    }
    part.text += next;
    this.store(part);
    this.units += next.length + gap;
    return true;
  }

  // text.done, part.done and output_item.done are increasingly authoritative
  // snapshots of an existing part. Empty placeholders must not erase prior text.
  private replace(
    output: number,
    index: number,
    text: string | undefined,
    rank: number,
    sequence?: number,
  ) {
    if (!text?.trim()) return false;
    const key = output + ':' + index;
    const part = this.outputs.get(output)?.parts.get(index);
    if (
      part &&
      (part.rank > rank ||
        (part.rank === rank && sequence !== undefined && sequence <= (part.sequence ?? -1)))
    )
      return false;
    const wasClipped = this.clippedAt;
    if (wasClipped === key) this.clippedAt = undefined;
    const gap = !part && this.units ? 2 : 0;
    const space = MAX_PUBLIC_REASONING_UNITS - this.units + (part?.text.length ?? 0) - gap;
    if (text.length > space) this.omit(key);
    const next = text.slice(0, Math.max(0, space));
    const changed = wasClipped !== this.clippedAt || next !== (part ? contents(part) : '');
    if (changed) this.cached = undefined;
    if (next) {
      this.store({ output, index, text: next, rank, ...(sequence !== undefined && { sequence }) });
      this.units += next.length - (part?.text.length ?? 0) + gap;
    }
    return changed;
  }

  private item(output: number, item: unknown, sequence?: number) {
    if (!object(item) || item.type !== 'reasoning' || !Array.isArray(item.summary)) return false;
    const previous = this.outputs.get(output);
    if (previous?.settled && sequence !== undefined && sequence <= (previous.sequence ?? -1))
      return false;
    if (!item.summary.some((part) => summaryText(part)?.trim())) return false;
    // A corrected item may move text between parts. Release its entire budget
    // before measuring replacements, leaving interleaved outputs intact.
    const clipped = this.clippedAt;
    if (clipped?.startsWith(output + ':')) this.clippedAt = undefined;
    if (previous) {
      this.outputs.delete(output);
      for (const part of previous.parts.values()) this.units -= part.text.length + 2;
      if (!this.outputs.size) this.units = 0;
    }
    for (const [index, part] of item.summary.entries())
      this.replace(output, index, summaryText(part), 3);
    const settled = this.outputs.get(output);
    if (settled) {
      settled.settled = true;
      if (sequence !== undefined) settled.sequence = sequence;
    }
    if (this.clippedAt !== clipped || previous?.parts.size !== settled?.parts.size) {
      this.cached = undefined;
      return true;
    }
    if (previous)
      for (const [index, part] of previous.parts)
        if (contents(part) !== settled?.parts.get(index)?.text) return true;
    return false;
  }

  observe(event: unknown): boolean {
    if (!object(event) || event.type !== 'native' || event.provider !== 'openai') return false;
    const raw = event.raw;
    if (!object(raw)) return false;
    if (raw.type === 'response.completed' && object(raw.response)) {
      const output = raw.response.output;
      if (!Array.isArray(output)) return false;
      const final = new PublicReasoningSummary();
      for (const [i, item] of output.entries()) final.item(i, item);
      this.completed = true;
      if (!final.value) return false;
      const changed = this.value !== final.value || this.truncated !== final.truncated;
      this.outputs.clear();
      this.cached = final.value;
      this.clippedAt = final.clippedAt;
      return changed;
    }
    if (this.completed) return false;
    const output = raw.output_index ?? 0;
    const index = raw.summary_index ?? 0;
    if (!position(output) || !position(index)) return false;
    const sequence = position(raw.sequence_number) ? raw.sequence_number : undefined;
    if (raw.type === 'response.output_item.done') return this.item(output, raw.item, sequence);
    if (this.outputs.get(output)?.settled) return false;
    switch (raw.type) {
      case 'response.reasoning_summary_text.delta':
        return typeof raw.delta === 'string' && this.append(output, index, raw.delta, sequence);
      case 'response.reasoning_summary_part.added':
        return this.append(output, index, summaryText(raw.part) ?? '', sequence, true);
      case 'response.reasoning_summary_text.done':
        return typeof raw.text === 'string' && this.replace(output, index, raw.text, 1, sequence);
      case 'response.reasoning_summary_part.done':
        return this.replace(output, index, summaryText(raw.part), 2, sequence);
      default:
        return false;
    }
  }
}

export function settledReasoningSummaryDetails(events: unknown[]): {
  reasoningSummary?: string;
  reasoningSummaryTruncated?: true;
} {
  const summary = new PublicReasoningSummary();
  for (const event of events) summary.observe(event);
  const reasoningSummary = summary.value;
  return reasoningSummary
    ? { reasoningSummary, ...(summary.truncated && { reasoningSummaryTruncated: true }) }
    : {};
}

export function settledReasoningSummary(events: unknown[]) {
  return settledReasoningSummaryDetails(events).reasoningSummary;
}
