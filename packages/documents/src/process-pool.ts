export const PDF_PROCESS_CONCURRENCY = 2;
export interface PdfProcessPermit {
  release(): void;
}
interface Waiter {
  signal?: AbortSignal;
  resolve: (permit: PdfProcessPermit) => void;
  reject: (reason: Error) => void;
  abort: () => void;
}
/** Fixed per-broker backpressure. No PDF bytes are read or retained by this queue. */
export class PdfProcessPool {
  private active = 0;
  private waiters: Waiter[] = [];
  get inUse() {
    return this.active;
  }
  get queued() {
    return this.waiters.length;
  }
  acquire(signal?: AbortSignal): Promise<PdfProcessPermit> {
    if (signal?.aborted) return Promise.reject(new Error('PDF_PROCESS_ABORTED'));
    if (this.active < PDF_PROCESS_CONCURRENCY) {
      this.active++;
      return Promise.resolve(this.permit());
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        ...(signal ? { signal } : {}),
        resolve,
        reject,
        abort: () => {
          const at = this.waiters.indexOf(waiter);
          if (at < 0) return;
          this.waiters.splice(at, 1);
          signal?.removeEventListener('abort', waiter.abort);
          reject(new Error('PDF_PROCESS_ABORTED'));
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', waiter.abort, { once: true });
      if (signal?.aborted) waiter.abort();
    });
  }
  private permit(): PdfProcessPermit {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.active--;
        const next = this.waiters.shift();
        if (next) {
          next.signal?.removeEventListener('abort', next.abort);
          this.active++;
          next.resolve(this.permit());
        }
      },
    };
  }
}
export const pdfProcessPool = new PdfProcessPool();
