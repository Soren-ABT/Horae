import { useEffect, useMemo } from 'react';
import type { KnowledgeReaderScope } from './knowledge-reader-types.js';

// One instance per keyed reader. A physical PDF render cannot be cancelled over
// IPC, so let it finish, then read only the page the user has stopped on.
export class ReaderPages<T extends object> {
  private readonly pages = new Map<number, T>();
  private pending: { key: number; result: Promise<T>; revision: number } | undefined;
  private revision = 0;
  private sequence = 0;

  constructor(private readonly limit: number) {}

  async read(key: number, fetchPage: () => Promise<T>): Promise<T | undefined> {
    const sequence = ++this.sequence;
    const cached = this.pages.get(key);
    if (cached) {
      this.pages.delete(key);
      this.pages.set(key, cached);
      return cached;
    }
    const pending = this.pending;
    if (pending) {
      if (this.limit && key === pending.key && pending.revision === this.revision)
        return pending.result;
      await pending.result.catch(() => {});
      if (sequence !== this.sequence) return;
    }
    const request = { key, result: fetchPage(), revision: this.revision };
    this.pending = request;
    try {
      const page = await request.result;
      if (this.limit && request.revision === this.revision) {
        this.pages.set(key, page);
        if (this.pages.size > this.limit) this.pages.delete(this.pages.keys().next().value!);
      }
      return page;
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  invalidate() {
    this.revision++;
    this.pages.clear();
  }

  cancel() {
    this.sequence++;
    this.invalidate();
  }
}

export function useReaderPages<T extends object>(scope: KnowledgeReaderScope, capacity: number) {
  // Task and attachment pages need a fresh authorization check even on back.
  const limit = scope.kind === 'LIBRARY' ? capacity : 0;
  const pages = useMemo(() => new ReaderPages<T>(limit), [limit]);
  useEffect(() => {
    const off = limit ? window.horae.onChange(() => pages.invalidate()) : undefined;
    return () => {
      off?.();
      pages.cancel();
    };
  }, [pages, limit]);
  return pages;
}
