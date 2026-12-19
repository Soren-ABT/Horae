/** Transient transport replies only. Business recovery remains in durable receipts. */
const paperOperations = new Set([
  'desktop.checkPaper',
  'desktop.savePaper',
  'desktop.attachPaperPdf',
]);
// These operations already bound their own network/parse work to 55–60 seconds.
// Their authenticated polls release the native pipe between requests.
export function pollDispatchTimeout(method: string) {
  return paperOperations.has(method) ? 70_000 : 12_000;
}
interface Reply {
  requestId: string;
  method: string;
  expiresAt: number;
  bytes: Uint8Array | null;
}
export class PendingPipeReplies {
  private readonly entries = new Map<string, Reply>();
  private bytes = 0;
  private prune(): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > Date.now()) continue;
      this.bytes -= entry.bytes?.byteLength ?? 0;
      this.entries.delete(key);
    }
  }
  start(
    clientNonce: string,
    requestId: string,
    method: string,
    run: () => Promise<Uint8Array>,
    unknown: () => Uint8Array,
  ): boolean {
    this.prune();
    if (this.entries.size >= 128 || this.entries.has(clientNonce)) return false;
    const entry: Reply = {
      requestId,
      method,
      expiresAt: Date.now() + pollDispatchTimeout(method) + 18_000,
      bytes: null,
    };
    this.entries.set(clientNonce, entry);
    void Promise.resolve()
      .then(run)
      .catch(unknown)
      .then((bytes) => {
        if (this.entries.get(clientNonce) !== entry) return;
        // A disconnected caller cannot retain unbounded large responses.
        entry.bytes = this.bytes + bytes.byteLength <= 8 * 1024 * 1024 ? bytes : unknown();
        this.bytes += entry.bytes.byteLength;
      });
    return true;
  }
  take(clientNonce: string, requestId: string): Reply | undefined {
    this.prune();
    const entry = this.entries.get(clientNonce);
    if (!entry || entry.requestId !== requestId) return undefined;
    if (entry.bytes) {
      this.entries.delete(clientNonce);
      this.bytes -= entry.bytes.byteLength;
    }
    return entry;
  }
}
