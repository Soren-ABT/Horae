import type { DocumentCommand, DocumentReply } from '../shared/document-workbench.js';
import type { DesktopController } from './ipc-types.js';
import { compileTex, discardPreview, type TexPreview } from './tex-compiler.js';
import { texRevisionInputs, type RevisionCache } from './tex-revision-inputs.js';

type CompileCommand = Extract<DocumentCommand, { action: 'compile' }>;
type CompileJob = { controller: AbortController; done: Promise<DocumentReply> };

/** An editor owns one completed preview and at most one running engine. */
export class TexEditor {
  private job: CompileJob | undefined;
  private preview: TexPreview | undefined;
  private revisionCache: RevisionCache | undefined;

  constructor(
    private engine: string,
    private api: Pick<DesktopController, 'getRevisionFile'>,
  ) {}

  get pdfPath() {
    return this.preview?.pdfPath;
  }

  async cancel() {
    this.job?.controller.abort();
    const previous = this.preview;
    this.preview = undefined;
    this.revisionCache = undefined;
    await discardPreview(previous);
  }

  async compile(args: CompileCommand, path: string | null): Promise<DocumentReply> {
    const previous = this.job;
    previous?.controller.abort();
    const controller = new AbortController();
    const job = { controller, done: this.run(args, path, controller.signal, previous) };
    this.job = job;
    try {
      const reply = await job.done;
      return controller.signal.aborted ? null : reply;
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      if (this.job === job) this.job = undefined;
    }
  }

  private async run(
    args: CompileCommand,
    path: string | null,
    signal: AbortSignal,
    previousJob: CompileJob | undefined,
  ): Promise<DocumentReply> {
    if (previousJob) await previousJob.done.catch(() => {});
    if (signal.aborted) return null;
    const research = args.workMode === 'research';
    if (this.preview && !!this.preview.research !== research) {
      const stale = this.preview;
      this.preview = undefined;
      this.revisionCache = undefined;
      await discardPreview(stale);
      signal.throwIfAborted();
    }
    const previous = this.preview;
    const revision =
      !path && args.revision
        ? texRevisionInputs(
            args.revision,
            this.api,
            !research ? null : args.force ? undefined : this.revisionCache,
          )
        : undefined;
    this.revisionCache = revision?.cache;
    const result = await compileTex(
      this.engine,
      args.text,
      path,
      signal,
      revision,
      research ? { previous: args.force ? undefined : previous } : undefined,
    );
    if (result.type === 'error') return result;
    if (signal.aborted) {
      if (result.preview !== previous) await discardPreview(result.preview);
      return null;
    }
    this.preview = result.preview;
    if (previous !== result.preview) await discardPreview(previous);
    const { pdf } = result;
    return {
      type: 'compiled',
      pdf: new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength),
      log: result.preview.log,
      ...(result.preview.research?.sync ? { sync: result.preview.research.sync } : {}),
    };
  }
}
