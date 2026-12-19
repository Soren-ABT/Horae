import type {
  AssistantPreviewPage,
  ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';

type Pending = { taskId: string; runId: string; finish: () => void };

/** Readers keep their own cursor. One waiter or a timeout always releases its slot. */
export class PreviewReaders {
  private readonly pending = new Map<string, Pending>();

  async read(input: ReadAssistantPreview, sample: () => AssistantPreviewPage | null) {
    const id = input.readerId;
    const previous = id && this.pending.get(id);
    if (previous && previous.taskId === input.taskId && previous.runId === input.runId)
      previous.finish();
    if (input.release) return null;
    const page = sample();
    if (!id || !input.waitMs || (page && (page.reset || page.nextSequence !== input.afterSequence)))
      return page;
    if (this.pending.has(id) || this.pending.size >= 64) throw new Error('PREVIEW_READERS_BUSY');
    // Sampling and registration are synchronous within one JS turn.
    await new Promise<void>((resolve) => {
      const finish = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, input.waitMs);
      this.pending.set(id, { taskId: input.taskId, runId: input.runId, finish });
    });
    return sample();
  }

  changed(taskId: string, runId: string | undefined) {
    for (const pending of this.pending.values()) {
      if (pending.taskId === taskId && pending.runId === runId) pending.finish();
    }
  }

  close() {
    for (const pending of this.pending.values()) pending.finish();
  }
}
