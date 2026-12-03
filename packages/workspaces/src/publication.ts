import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDirectory, syncDirectory } from '../../storage/src/files.js';
import {
  acquirePublicationClaim,
  assertPublicationClaim,
  releasePublicationClaim,
  releaseCompletedPublicationClaims,
  reapDeadPublicationTemps,
  type PublicationClaim,
} from './publication-locks.js';
import {
  preparePublicationFiles,
  convergePublication,
  cleanupPublicationFiles,
  assertPublicationTempsAbsent,
} from './publication-files.js';
import {
  PUBLICATION_DIRECTORY,
  PublicationJournalSchema,
  durablePublicationFile,
  loadPublication,
  publicationIdentity,
  type PublicationInput,
  type PublicationJournal,
  type PublicationDecision,
} from './publication-types.js';

export type {
  PublicationInput,
  PublicationInputFile,
  PublicationJournal,
  PublicationDecision,
} from './publication-types.js';
export { PUBLICATION_DIRECTORY } from './publication-types.js';
export { reapExitedThreadPublicationClaims } from './publication-locks.js';
export interface PublicationRecovery {
  id: string;
  status: 'RECOVERED' | 'BLOCKED';
  decision: PublicationDecision;
  reason: string | null;
}
/** Owns durable intents only; caller supplies the authoritative committed DB decision. */
export class WorkspacePublicationManager {
  readonly dataDir: string;
  private readonly held = new Map<string, PublicationClaim>();
  constructor(dataDir: string) {
    this.dataDir = ensureDirectory(dataDir);
  }
  private directory(): string {
    return ensureDirectory(join(this.dataDir, PUBLICATION_DIRECTORY));
  }
  private path(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('INVALID_PUBLICATION_ID');
    return join(this.directory(), id + '.json');
  }
  private read(id: string): PublicationJournal {
    const journal = loadPublication(this.path(id));
    if (journal.id !== id || journal.dataDir !== this.dataDir)
      throw new Error('PUBLICATION_LOCATION_MISMATCH');
    const {
      createdDirectories: _directories,
      id: _id,
      checksum: _checksum,
      completion: _completion,
      ...body
    } = journal;
    if (publicationIdentity(body) !== id) throw new Error('PUBLICATION_IDENTITY_MISMATCH');
    return journal;
  }
  private claim(journal: PublicationJournal): void {
    let claim = this.held.get(journal.id);
    if (!claim) {
      claim = acquirePublicationClaim(this.dataDir, this.path(journal.id), journal.id, [
        ...new Set(journal.files.map((file) => file.root)),
      ]);
      this.held.set(journal.id, claim);
    }
    assertPublicationClaim(claim);
  }
  stage(input: PublicationInput): string {
    const prepared = preparePublicationFiles(input.files);
    const body = {
      version: 1 as const,
      dataDir: this.dataDir,
      taskId: input.taskId,
      commandId: input.commandId,
      ownerEpoch: input.ownerEpoch ?? 0,
      authorityVersion: input.authorityVersion ?? 0,
      fromRevision: input.fromRevision,
      toRevision: input.toRevision,
      files: prepared.files,
    };
    const id = publicationIdentity(body);
    let raw = {
      ...body,
      id,
      createdDirectories: prepared.createdDirectories,
      completion: null as boolean | null,
    };
    let journal = PublicationJournalSchema.parse({ ...raw, checksum: publicationIdentity(raw) });
    if (existsSync(this.path(id))) throw new Error('PUBLICATION_RECOVERY_REQUIRED');
    this.claim(journal);
    try {
      // Check again under the directory claim before recording the complete before/after images.
      const checked = preparePublicationFiles(input.files);
      raw = { ...body, id, createdDirectories: checked.createdDirectories, completion: null };
      journal = PublicationJournalSchema.parse({ ...raw, checksum: publicationIdentity(raw) });
      assertPublicationTempsAbsent(journal);
      durablePublicationFile(this.path(id), journal);
    } catch (error) {
      if (!existsSync(this.path(id))) this.release(id);
      throw error;
    }
    return id;
  }
  apply(id: string): void {
    const journal = this.read(id);
    if (journal.completion !== null) throw new Error('PUBLICATION_ALREADY_COMPLETED');
    this.claim(journal);
    convergePublication(journal, true);
  }
  /** Run only after the actual outer transaction committed or rolled back. */
  finish(id: string, accepted: boolean): void {
    const journal = this.read(id);
    if (journal.completion === null) {
      this.claim(journal);
      convergePublication(journal, accepted);
      cleanupPublicationFiles(journal, accepted);
      const { checksum: _checksum, ...body } = journal;
      const completed = { ...body, completion: accepted };
      durablePublicationFile(
        this.path(id),
        { ...completed, checksum: publicationIdentity(completed) },
        true,
      );
    } else if (journal.completion !== accepted) throw new Error('PUBLICATION_DECISION_MISMATCH');
    // If removal is interrupted, the terminal intent is safe to clean without touching
    // source files again, even after another dataDir legitimately publishes this root.
    releaseCompletedPublicationClaims(this.dataDir, id);
    this.held.delete(id);
    unlinkSync(this.path(id));
    syncDirectory(this.directory());
  }
  private release(id: string): void {
    const claim = this.held.get(id);
    if (claim) {
      releasePublicationClaim(claim);
      this.held.delete(id);
    }
  }
  pending(): PublicationJournal[] {
    const directory = join(this.dataDir, PUBLICATION_DIRECTORY);
    if (!existsSync(directory)) return [];
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('UNSAFE_DIRECTORY: ' + directory);
    // Most actor commands have no file effect. Avoid three full ancestor walks
    // in that path; every nonempty entry still gets the complete existing checks.
    if (readdirSync(directory).length === 0) return [];
    reapDeadPublicationTemps(this.directory());
    return readdirSync(this.directory())
      .filter((name) => !/^([a-f0-9]{64}\.json)\.[0-9]+-[0-9]+-[a-f0-9-]+\.tmp$/.test(name))
      .map((name) => {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('UNKNOWN_PUBLICATION_ENTRY');
        return this.read(name.slice(0, -5));
      });
  }
  recover(decide: (journal: PublicationJournal) => PublicationDecision): PublicationRecovery[] {
    return this.pending().map((journal) => {
      let decision: PublicationDecision = 'BLOCKED';
      try {
        decision = decide(journal);
        if (decision === 'BLOCKED')
          return {
            id: journal.id,
            status: 'BLOCKED' as const,
            decision,
            reason: 'PUBLICATION_AUTHORITY_UNCONFIRMED',
          };
        this.finish(journal.id, decision === 'ACCEPTED');
        return { id: journal.id, status: 'RECOVERED' as const, decision, reason: null };
      } catch (error) {
        return {
          id: journal.id,
          status: 'BLOCKED' as const,
          decision,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }
}
