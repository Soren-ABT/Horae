import { verifyExecutionArtifacts } from '../../execution/src/artifact-profile.js';
import { dirname } from 'node:path';
import type { Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';

interface Assembly {
  taskId: string;
  workspaceRevisionHash: string;
  inputManifestHash: string;
  scopeId: string;
  candidateArtifactHash: string;
  sequence: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
}
/** Child validation does not transfer to the assembled workspace. Reuse exact execution facts only. */
export class IntegrationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  assembled(
    task: Task,
    scopeId: string,
    candidateArtifactHash: string,
    workspaceRevisionHash: string,
  ) {
    const inputManifestHash = loadWorkspaceRevision(
      dirname(this.artifacts.directory),
      workspaceRevisionHash,
    ).project.manifestHash;
    const sequence = this.store.appendEvent({
      taskId: task.id,
      type: 'IntegrationAssembled',
      payload: { workspaceRevisionHash, inputManifestHash, scopeId, candidateArtifactHash },
    });
    this.store.putRecord('integration-assembly', workspaceRevisionHash, {
      taskId: task.id,
      workspaceRevisionHash,
      inputManifestHash,
      scopeId,
      candidateArtifactHash,
      sequence,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
    } satisfies Assembly);
  }
  required(task: Task, workspaceRevisionHash: string | null): boolean {
    const grant = this.store.getRecord<{ state: string; environment?: { profile: string } }>(
      'user-execution-grant',
      task.id,
    );
    if (
      grant?.state !== 'ACTIVE' ||
      !grant.environment ||
      grant.environment.profile === 'docker-offline-v1'
    )
      return false;
    const check = this.check(task, workspaceRevisionHash);
    return check !== null && check.status !== 'PASS';
  }
  check(task: Task, workspaceRevisionHash: string | null) {
    const assembly = workspaceRevisionHash
      ? this.store.getRecord<Assembly>('integration-assembly', workspaceRevisionHash)
      : null;
    if (!assembly || assembly.taskId !== task.id) return null;
    const jobs = this.store.listRecords<ExecutionJob>('execution-job').filter((job) => {
      if (
        job.taskId !== task.id ||
        job.inputVersion !== task.inputVersion ||
        job.contractVersion !== task.contractVersion ||
        job.authorizationVersion !== task.authorizationVersion ||
        job.descriptor.inputManifestHash !== assembly.inputManifestHash ||
        job.state !== 'CLEANED'
      )
        return false;
      const admitted = this.store.db
        .prepare(
          "SELECT seq AS sequence FROM events WHERE task_id=? AND type='ExecutionAdmitted' AND json_extract(json,'$.jobId')=? ORDER BY seq DESC LIMIT 1",
        )
        .get(task.id, job.id) as { sequence: number } | undefined;
      return !!admitted && admitted.sequence > assembly.sequence;
    });
    const passed = jobs.find((j) => {
      if (
        j.outcome !== 'EXITED' ||
        j.observation?.exitCode !== 0 ||
        j.output?.completeness !== 'OUTPUTS_VERIFIED' ||
        !j.output.artifactManifestHash ||
        !j.handle
      )
        return false;
      try {
        verifyExecutionArtifacts(this.artifacts, j.output.artifactManifestHash, j.descriptor, {
          ...j.handle,
          exitCode: j.observation.exitCode,
        });
        return true;
      } catch {
        return false;
      }
    });
    return {
      workspaceRevisionHash: assembly.workspaceRevisionHash,
      inputManifestHash: assembly.inputManifestHash,
      status: passed
        ? ('PASS' as const)
        : jobs.length
          ? ('INCONCLUSIVE' as const)
          : ('REQUIRED' as const),
      jobId: passed?.id ?? null,
      receiptArtifactHash: passed?.resultArtifactHash ?? null,
      sourceCandidateHash: assembly.candidateArtifactHash,
      scope:
        'Execution of the exact combined file set after assembly; semantic criteria require their own evidence.',
      instruction:
        'Dispatch a worker against the assembled workspace to run the combined checks; source scopes and older execution results do not validate this combination.',
    };
  }
}
