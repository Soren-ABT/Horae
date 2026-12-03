import { HoraeError } from '../../contracts/src/index.js';
import type { ContextBlock, ContextJob } from '../../contracts/src/context-management.js';

type SourceRange = Pick<ContextBlock, 'artifactHash' | 'offsetBytes' | 'lengthBytes'>;

function covers(block: SourceRange, source: SourceRange) {
  return (
    block.artifactHash === source.artifactHash &&
    Number.isSafeInteger(source.offsetBytes) &&
    Number.isSafeInteger(source.lengthBytes) &&
    source.lengthBytes >= 0 &&
    source.offsetBytes >= block.offsetBytes &&
    source.offsetBytes + source.lengthBytes <= block.offsetBytes + block.lengthBytes
  );
}

/** Resolves the exact issued byte ranges and all original sources behind a summary. */
export class ContextSourceDirectory {
  private readonly blocks: Map<string, ContextBlock>;
  private readonly current: Map<string, ContextBlock>;
  private readonly reads: Map<string, ContextJob['reads'][number]>;
  private readonly checking = new Set<string>();
  private readonly validated = new Set<string>();

  constructor(
    job: Pick<ContextJob, 'blocks' | 'reads'>,
    private readonly authorize: (block: ContextBlock) => void,
    current: ContextBlock[] = [],
  ) {
    this.blocks = new Map(job.blocks.map((block) => [block.blockId, block]));
    this.reads = new Map(job.reads.map((read) => [read.id, read]));
    this.current = new Map(current.map((block) => [block.blockId, block]));
  }

  read(id: string) {
    const read = this.reads.get(id);
    if (!read) throw new HoraeError('SOURCE_NOT_LOADED', 'Summary cites an unread source');
    this.source(read.blockId, read);
    return read;
  }

  source(id: string, range?: SourceRange): ContextBlock {
    const block = this.blocks.get(id);
    if (!block)
      throw new HoraeError('CONTEXT_SOURCE_UNKNOWN', 'Source is outside the issued directory');
    const current = this.current.get(id);
    if ((range && !covers(block, range)) || (current && !covers(current, range ?? block)))
      throw new HoraeError(
        'CONTEXT_SOURCE_RANGE',
        'The source version or issued byte range changed',
      );
    if (this.validated.has(id)) return block;
    if (this.checking.has(id))
      throw new HoraeError('CONTEXT_SOURCE_CYCLE', 'Summary source references form a cycle');
    this.checking.add(id);
    try {
      for (const parent of block.derivedFrom ?? []) this.source(parent.id, parent);
      this.authorize(block);
      this.validated.add(id);
    } finally {
      this.checking.delete(id);
    }
    return block;
  }
}
