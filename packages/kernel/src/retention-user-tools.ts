import { z } from 'zod';
import { KnowledgeRankingSchema } from '../../contracts/src/knowledge.js';
import { McpToolReceiptSchema, McpToolResultSchema } from '../../contracts/src/mcp-tool.js';
import { ProjectToolResultSchema } from '../../contracts/src/project.js';
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';
import { BrowserToolResultSchema } from '../../contracts/src/browser.js';
import {
  WebSearchReceiptSchema,
  WebSearchToolResultSchema,
} from '../../contracts/src/web-search.js';
import { ObjectRefSchema, ObjectToolResultSchema } from '../../contracts/src/objects.js';
import {
  ExecutionToolResultSchema,
  ExecutionRequestErrorResultSchema,
  WorkspaceLogToolResultSchema,
} from '../../contracts/src/user-execution.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserFormat,
  type UserRetentionResult,
} from './retention-user-common.js';
import {
  knowledgeBindingRetention,
  userKnowledgeArtifactRetention,
} from './retention-user-knowledge.js';
import {
  researchPatchRetention,
  researchSourceRetention,
  userResearchArtifactRetention,
} from './retention-user-research.js';

const formats: Readonly<Record<string, UserFormat>> = {
  'project.list': 'project-tool-result',
  'project.read': 'project-tool-result',
  'project.search': 'project-tool-result',
  'workspace.list': 'workspace-tool-result',
  'workspace.read': 'workspace-tool-result',
  'workspace.search': 'workspace-tool-result',
  'workspace.edit': 'workspace-tool-result',
  'workspace.run': 'execution-result',
  'workspace.log': 'workspace-log-result',
  'knowledge.search': 'knowledge-tool-result',
  'knowledge.read': 'knowledge-tool-result',
  'research.read': 'research-tool-result',
  'research.propose': 'research-tool-result',
  'research.patch': 'research-tool-result',
  'research.check': 'research-tool-result',
  'browser.control': 'browser-tool-result',
  'net.search': 'web-search-tool-result',
  'mcp.catalog': 'mcp-tool-result',
  'mcp.call': 'mcp-tool-result',
  'agent.delegate': 'delegate-tool-result',
  'context.inspect': 'object-tool-result',
  'tools.discover': 'object-tool-result',
  'objects.list': 'object-tool-result',
  'objects.read': 'object-tool-result',
  'objects.assess': 'object-tool-result',
  'objects.transform': 'execution-result',
  'procedures.read': 'object-tool-result',
  'procedures.apply': 'execution-result',
  'research.view.read': 'research-view-tool-result',
  'research.patch.propose': 'research-patch-tool-result',
};
export function toolResultFormat(call: { name: string }): UserFormat {
  const format = formats[call.name];
  if (!format) throw new Error(`UNSUPPORTED_TOOL_RESULT_FAMILY:${call.name}`);
  return format;
}
export function toolResultRetention(
  call: { name: string },
  hash: unknown,
  path: string,
): UserRetentionResult {
  return retentionResult([retentionEdge(hash, toolResultFormat(call), path)]);
}
const isAddress = (value: unknown): value is string =>
  typeof value === 'string' && value !== '0'.repeat(64);
export function toolCallRetention(raw: unknown): UserRetentionResult {
  const call = WorkProposalSchema.shape.tool.unwrap().parse(raw);
  const refs = referencedArtifacts(call, [
    ['arguments.inputs.*.version', 'opaque'],
    ['arguments.previous.source.version', 'opaque'],
    ['arguments.previous.programHash', 'opaque'],
    ['arguments.previous.witnessHashes.*', 'opaque'],
    ['arguments.target.source.version', 'opaque'],
    ['arguments.target.programHash', 'opaque'],
    ['arguments.target.witnessHashes.*', 'opaque'],
    ['arguments.dossier.artifactHash', 'research-dossier'],
    ['arguments.viewHash', 'evidence-view'],
  ]);
  if (call.name === 'objects.read')
    refs.push(retentionEdge(call.arguments.version, 'opaque', 'arguments.version'));
  if (call.name === 'procedures.read' || call.name === 'procedures.apply')
    refs.push(retentionEdge(call.arguments.version, 'procedure-definition', 'arguments.version'));
  if (call.name === 'procedures.apply' && call.arguments.validationCaseHash)
    refs.push(
      retentionEdge(
        call.arguments.validationCaseHash,
        'procedure-validation-case',
        'arguments.validationCaseHash',
      ),
    );
  return combineRetention(
    retentionResult(refs),
    call.name === 'research.propose'
      ? combineRetention(
          ...call.arguments.draft.sources.map((source, i) =>
            researchSourceRetention(source, `arguments.draft.sources[${i}]`),
          ),
        )
      : undefined,
    call.name === 'research.patch' || call.name === 'research.patch.propose'
      ? researchPatchRetention(call.arguments.patch, 'arguments.patch')
      : undefined,
  );
}
export function userToolRequestRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(raw, USER_RECORD_FIELDS['user-tool-request']!, 'user-tool-request');
  const call = WorkProposalSchema.shape.tool.unwrap().parse(value.call);
  if (value.knowledgeRanking !== undefined) {
    if (call.name !== 'knowledge.search') throw new Error('UNEXPECTED_KNOWLEDGE_RANKING');
    KnowledgeRankingSchema.parse(value.knowledgeRanking);
  }
  const edges = referencedArtifacts(value, [
    ['sourceProposalHash', 'model-output'],
    ['revisionHash', 'workspace-revision'],
  ]);
  if (isAddress(value.capabilityManifestHash))
    edges.push(
      retentionEdge(value.capabilityManifestHash, 'capability-manifest', 'capabilityManifestHash'),
    );
  // Admission deliberately writes a zero sentinel for unbound/browser/delegate requests.
  if (isAddress(value.manifestHash)) {
    const format = value.knowledge
      ? 'knowledge-generation'
      : value.research
        ? 'research-policy'
        : call.name.startsWith('project.') || value.workspaceId
          ? 'project-manifest'
          : null;
    if (format) edges.push(retentionEdge(value.manifestHash, format, 'manifestHash'));
  }
  if (value.receiptArtifactHash != null)
    edges.push(
      retentionEdge(value.receiptArtifactHash, 'user-tool-receipt', 'receiptArtifactHash'),
    );
  return combineRetention(
    toolCallRetention(call),
    retentionResult(edges),
    value.resultArtifactHash == null
      ? undefined
      : toolResultRetention(call, value.resultArtifactHash, 'resultArtifactHash'),
    value.knowledge ? knowledgeBindingRetention(value.knowledge, 'knowledge') : undefined,
    retentionResult(
      referencedArtifacts(value, [['research.policyArtifactHash', 'research-policy']]),
    ),
  );
}
export function userToolRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (kind === 'user-tool-request')
    return applyUserRecordRule(kind, id, raw, {
      fields: USER_RECORD_FIELDS[kind]!,
      inspect: userToolRequestRetention,
    });
  if (kind === 'program-tool-receipt')
    return applyUserRecordRule(kind, id, raw, {
      fields: USER_RECORD_FIELDS[kind]!,
      inspect(value) {
        const response = closedObject(
          value.response,
          'localRequestId status result receiptHash reason executor',
          'program-broker-response',
        );
        if (response.executor === 'workspace' || response.executor === 'program-state')
          return retentionResult(referencedArtifacts(response, [['receiptHash', 'opaque']]));
        return combineRetention(
          retentionResult(referencedArtifacts(response, [['receiptHash', 'user-tool-receipt']])),
          response.result == null ? undefined : objectToolResultRetention(response.result),
        );
      },
    });
  return undefined;
}
const workspaceRefs = [
  ['manifestHash', 'project-manifest'],
  ['revisionHash', 'workspace-revision'],
  ['sourceRefs.*.artifactHash', 'opaque'],
  ['payload.entries.*.artifactHash', 'opaque'],
  ['payload.matches.*.artifactHash', 'opaque'],
  ['payload.nextRevisionHash', 'workspace-revision'],
  ['payload.changes.*.beforeHash', 'opaque'],
  ['payload.changes.*.afterHash', 'opaque'],
] as const;
const objectRef = (raw: unknown, path: string) => {
  const value = ObjectRefSchema.parse(raw);
  // Object readers/transforms consume these bytes; the object version itself is the CAS address.
  return retentionResult([retentionEdge(value.version, 'opaque', `${path}.version`)]);
};
function objectToolResultRetention(raw: unknown): UserRetentionResult {
  const value = ObjectToolResultSchema.parse(raw);
  const payload = value.payload as Record<string, unknown>;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('INVALID_OBJECT_TOOL_PAYLOAD');
  if (payload.kind === 'error') {
    z.strictObject({ kind: z.literal('error'), code: z.string(), message: z.string() }).parse(
      payload,
    );
    return retentionResult();
  }
  if (payload.kind === 'tool-directory') {
    closedObject(payload, 'kind availableTools schema instruction', 'tool-directory');
    return retentionResult();
  }
  if (payload.kind === 'object-directory') {
    const parsed = z
      .strictObject({
        kind: z.literal('object-directory'),
        items: z.array(ObjectRefSchema),
        total: z.number(),
        nextAfterObjectId: z.string().nullable(),
      })
      .parse(payload);
    return combineRetention(
      ...parsed.items.map((ref, index) => objectRef(ref, `payload.items[${index}]`)),
    );
  }
  if (payload.kind === 'object-page') {
    closedObject(
      payload,
      'kind ref offsetBytes bytesRead totalBytes nextOffsetBytes encoding data text',
      'object-page',
    );
    return objectRef(payload.ref, 'payload.ref');
  }
  if (payload.kind === 'context-view') {
    closedObject(
      payload,
      'kind viewId operationId generation inputBytes sources totalSources nextOffset omittedIds totalOmitted',
      'context-inspection',
    );
    if (!Array.isArray(payload.sources)) throw new Error('INVALID_CONTEXT_INSPECTION_SOURCES');
    for (const source of payload.sources)
      closedObject(
        source,
        'id kind artifactHash exposure offsetBytes lengthBytes recall',
        'context-inspection-source',
      );
    return retentionResult(
      referencedArtifacts(payload, [
        ['sources.*.artifactHash', 'opaque'],
        ['sources.*.recall.generationHash', 'knowledge-generation'],
        ['sources.*.recall.version', 'opaque'],
      ]),
    );
  }
  if (payload.kind === 'procedure') {
    closedObject(
      payload,
      'kind version state codeHash offsetBytes totalBytes nextOffsetBytes encoding content history',
      'procedure-page',
    );
    return retentionResult(
      referencedArtifacts(payload, [
        ['version', 'procedure-definition'],
        ['codeHash', 'opaque'],
        ['history.*.receiptHash', 'user-tool-receipt'],
      ]),
    );
  }
  if (payload.disposition !== undefined) {
    closedObject(
      payload,
      'disposition action reason observationId createsObservation value source metric recordCount independentObservationCount instruction',
      'object-assessment',
    );
    return retentionResult(referencedArtifacts(payload, [['source.version', 'opaque']]));
  }
  throw new Error(`UNSUPPORTED_OBJECT_TOOL_PAYLOAD:${String(payload.kind)}`);
}
function receiptRetention(raw: unknown): UserRetentionResult {
  const mcp = McpToolReceiptSchema.safeParse(raw);
  if (mcp.success)
    return retentionResult([
      retentionEdge(mcp.data.resultArtifactHash, 'mcp-tool-result', 'resultArtifactHash'),
    ]);
  const search = WebSearchReceiptSchema.safeParse(raw);
  if (search.success)
    return retentionResult([
      retentionEdge(search.data.resultArtifactHash, 'web-search-tool-result', 'resultArtifactHash'),
    ]);
  const value = closedObject(
    raw,
    'version executorVersion requestId attemptId argsHash snapshotId manifestHash workspaceId revisionHash knowledge research jobId resultArtifactHash',
    'user-tool-receipt',
  );
  z.literal(1).parse(value.version);
  const executor = z
    .enum([
      'project-readonly-v1',
      'workspace-v1',
      'browser-v1',
      'builtin-knowledge-mcp-v1',
      'workspace-local-v1',
      'runtime-objects-v1',
      'research-local-v1',
      'docker-offline-v1',
    ])
    .parse(value.executorVersion);
  z.string().min(1).parse(value.requestId);
  z.string().min(1).parse(value.attemptId);
  const resultFormat: UserFormat =
    executor === 'project-readonly-v1'
      ? 'project-tool-result'
      : executor === 'workspace-v1'
        ? 'workspace-tool-result'
        : executor === 'browser-v1'
          ? 'browser-tool-result'
          : executor === 'builtin-knowledge-mcp-v1'
            ? 'knowledge-tool-result'
            : executor === 'runtime-objects-v1'
              ? 'object-tool-result'
              : executor === 'research-local-v1'
                ? 'research-tool-result'
                : 'user-tool-result';
  return combineRetention(
    retentionResult([
      retentionEdge(value.resultArtifactHash, resultFormat, 'resultArtifactHash'),
      ...referencedArtifacts(value, [
        ['manifestHash', 'project-manifest'],
        ['revisionHash', 'workspace-revision'],
        ['research.policyArtifactHash', 'research-policy'],
      ]),
    ]),
    value.knowledge ? knowledgeBindingRetention(value.knowledge, 'knowledge') : undefined,
  );
}
export function userToolArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'user-tool-receipt') return receiptRetention(raw);
  if (format === 'project-tool-result')
    return retentionResult(referencedArtifacts(ProjectToolResultSchema.parse(raw), workspaceRefs));
  if (format === 'workspace-tool-result')
    return retentionResult(
      referencedArtifacts(WorkspaceToolResultSchema.parse(raw), workspaceRefs),
    );
  if (format === 'browser-tool-result') {
    BrowserToolResultSchema.parse(raw);
    return retentionResult();
  }
  if (format === 'web-search-tool-result') {
    WebSearchToolResultSchema.parse(raw);
    return retentionResult();
  }
  if (format === 'mcp-tool-result') {
    McpToolResultSchema.parse(raw);
    return retentionResult();
  }
  if (format === 'workspace-log-result')
    return retentionResult(
      referencedArtifacts(WorkspaceLogToolResultSchema.parse(raw), [
        ...workspaceRefs,
        ['payload.sourceWorkspaceRevisionHash', 'workspace-revision'],
        ['payload.artifactHash', 'opaque'],
      ]),
    );
  if (format === 'execution-tool-result') {
    const value = ExecutionToolResultSchema.or(ExecutionRequestErrorResultSchema).parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ...workspaceRefs,
        ['payload.artifactManifestHash', 'execution-manifest'],
        ['payload.batchValidation.artifactManifestHash', 'execution-manifest'],
        ['payload.procedureValidation.procedureVersion', 'procedure-definition'],
        ['payload.procedureValidation.outputManifestHash', 'execution-manifest'],
        ['payload.objects.*.version', 'opaque'],
        ['payload.stdoutHash', 'opaque'],
        ['payload.stderrHash', 'opaque'],
      ]),
    );
  }
  if (format === 'object-tool-result') return objectToolResultRetention(raw);
  if (format === 'delegate-tool-result') {
    // A denied admission has no child session or answer artifact to retain.
    if (
      z
        .strictObject({
          status: z.literal('INVALID_REQUEST'),
          code: z.string(),
          message: z.string(),
        })
        .safeParse(raw).success
    )
      return retentionResult();
    const value = z
      .strictObject({
        status: z.enum(['OK', 'ERROR']),
        code: z.string().nullable(),
        subagentId: z.string(),
        assurance: z.literal('untrusted-subagent-observation'),
        answer: z.string().nullable(),
        sourceArtifactHash: z.string().nullable(),
        actualCost: z.number(),
      })
      .parse(raw);
    return retentionResult(referencedArtifacts(value, [['sourceArtifactHash', 'opaque']]));
  }
  if (format === 'user-tool-result') {
    for (const candidate of [
      'project-tool-result',
      'workspace-tool-result',
      'execution-tool-result',
      'workspace-log-result',
      'knowledge-tool-result',
      'research-tool-result',
      'browser-tool-result',
      'web-search-tool-result',
      'mcp-tool-result',
      'object-tool-result',
      'delegate-tool-result',
    ]) {
      try {
        const result =
          userToolArtifactRetention(candidate, raw) ??
          userKnowledgeArtifactRetention(candidate, raw) ??
          userResearchArtifactRetention(candidate, raw);
        if (result) return result;
      } catch {
        /* Only a complete owning schema may identify a union member. */
      }
    }
    throw new Error('UNSUPPORTED_TOOL_RESULT_FORMAT');
  }
  return undefined;
}
