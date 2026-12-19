import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AgentMdRule } from '../../contracts/src/agent-md.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { ClusterActionSchema, ClusterTaskPacketSchema } from '../../contracts/src/cluster.js';
import {
  CoordinationProposalSchema,
  CompositionReportSchema,
} from '../../contracts/src/delegation.js';
import { ManagerReplySchema } from '../../contracts/src/context-management.js';
import {
  DialogueReportSchema,
  DialogueSubmissionSchema,
  DialogueStageReportSchema,
  DiscussionReadSchema,
  DialogueVerificationInputSchema,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  ReasoningReportInputSchema,
  ReasoningDispositionSchema,
} from '../../contracts/src/reasoning-assist.js';
import {
  ProcedureDefinitionSchema,
  ProcedureValidationResultSchema,
} from '../../contracts/src/procedures.js';
import {
  ResearchSourceSchema,
  ResearchDraftSchema,
  ResearchPatchSchema,
} from '../../contracts/src/research.js';
import { ResearchToolResultSchema } from '../../contracts/src/research-tool.js';
import { EvidenceGapSchema, ManagerReadSchema } from '../../contracts/src/context-management.js';
import { ReadingAnalysisSchema } from '../../contracts/src/context-reading.js';
import { MemoryUpdateSchema } from '../../contracts/src/context-runtime.js';
import { MODEL_TOOL_NAMES, toolDefinition } from './tool-registry.js';

const protocols: Array<[string, string, AgentMdRule['roles'], string, z.ZodType]> = [
  [
    'work-proposals',
    'Structured work proposals',
    ['main', 'commander', 'worker', 'reasoning'],
    'Use this only for a structured work proposal. In native chat follow the delivery protocol of the current turn.',
    WorkProposalSchema,
  ],
  [
    'cluster-actions',
    'Ultra work actions',
    ['commander', 'worker'],
    'Choose actions allowed for this work package and track observed dispatch outcomes.',
    ClusterActionSchema,
  ],
  [
    'cluster-packet',
    'Work package input',
    ['commander', 'worker'],
    'Check root constraints, assigned scope and handoff material.',
    ClusterTaskPacketSchema,
  ],
  [
    'coordination',
    'Coordination',
    ['commander', 'worker'],
    'Check dependencies, assumptions, open points and reasons for changes.',
    CoordinationProposalSchema,
  ],
  [
    'composition',
    'Work package integration',
    ['commander'],
    'Preserve evidence, conflicts and conditions when combining contributions.',
    CompositionReportSchema,
  ],
  [
    'context-reply',
    'Context management reply',
    ['context'],
    'Use job inputs to decide whether to retrieve, organize or leave the context unchanged.',
    ManagerReplySchema,
  ],
  [
    'discussion-report',
    'Discussion report',
    ['main', 'commander', 'worker', 'reasoning'],
    'Use the actual report and check its stage and cited conclusions.',
    DialogueReportSchema,
  ],
  [
    'procedures',
    'Reusable procedures',
    ['main', 'worker', 'context'],
    'Read applicable procedures and check version and inputs.',
    ProcedureDefinitionSchema,
  ],
  [
    'memory-update',
    'Memory update',
    ['main', 'worker', 'context'],
    'Record source and scope, pinned versions and actual receipts.',
    MemoryUpdateSchema,
  ],
  [
    'dialogue-answer',
    'Discussion submission',
    ['reasoning'],
    'Answer the question at the stage assigned to this seat and include its evidence.',
    DialogueSubmissionSchema,
  ],
  [
    'dialogue-stage',
    'Discussion stage report',
    ['main', 'commander', 'reasoning'],
    'Check resolved questions, open conditions and subsequent readers.',
    DialogueStageReportSchema,
  ],
  [
    'dialogue-read',
    'Discussion materials',
    ['reasoning'],
    'Locate sources using the supplied directory and continue at the returned offset.',
    DiscussionReadSchema,
  ],
  [
    'dialogue-verification',
    'Discussion verification',
    ['main', 'commander', 'reasoning'],
    'Check the claim, source references and verification actually scheduled.',
    DialogueVerificationInputSchema,
  ],
  [
    'reasoning-claims',
    'Local reasoning claims',
    ['main', 'worker', 'reasoning'],
    'Provide checkable statements, premises and outstanding steps.',
    ReasoningReportInputSchema,
  ],
  [
    'reasoning-disposition',
    'Reasoning disposition',
    ['main', 'worker'],
    'Identify the applicable findings, conditions and reasons for adoption.',
    ReasoningDispositionSchema,
  ],
  [
    'procedure-validation',
    'Procedure validation',
    ['main', 'worker', 'context'],
    'Separate input coverage, expected outcomes and observed results. Include the procedure version.',
    ProcedureValidationResultSchema,
  ],
  [
    'manager-read',
    'Context source locators',
    ['context'],
    'Use references, paging and read scopes allowed for the current job.',
    ManagerReadSchema,
  ],
  [
    'evidence-gap',
    'Evidence gaps',
    ['context', 'reasoning'],
    'Identify the question, current coverage and missing observation.',
    EvidenceGapSchema,
  ],
  [
    'reading-analysis',
    'Reading record',
    ['context', 'worker'],
    'Keep the source location, scope and relevance of each passage.',
    ReadingAnalysisSchema,
  ],
];

const research: Array<[string, string, string, z.ZodType]> = [
  [
    'research-sources',
    'Research sources',
    'Check the original file, locator, input version and source type.',
    ResearchSourceSchema,
  ],
  [
    'research-draft',
    'Research dossier draft',
    'Distinguish claims, cited evidence, inferences and untested ideas for the question.',
    ResearchDraftSchema,
  ],
  [
    'research-patch',
    'Research dossier revision',
    'Apply changes against the version read and preserve the supporting evidence.',
    ResearchPatchSchema,
  ],
  [
    'research-result',
    'Research receipt',
    'Check the outcome, coverage and next readable range.',
    ResearchToolResultSchema,
  ],
];

/** Reference chapters document the shipping contracts. Runtime grants still own the tool surface. */
export function factoryAgentMarkdown() {
  const intro = readFileSync(new URL('../agent-defaults/AGENTS.md', import.meta.url), 'utf8');
  const chapters: string[] = [intro.trimEnd()];
  function section(title: string, rule: AgentMdRule, guide: string, schema: unknown) {
    chapters.push(
      [
        '## ' + title,
        '<!-- horae ' + JSON.stringify(rule) + ' -->',
        guide,
        '',
        '~~~json',
        JSON.stringify(schema, null, 2),
        '~~~',
      ].join('\n'),
    );
  }
  for (const name of MODEL_TOOL_NAMES) {
    const tool = toolDefinition(name)!;
    section(
      name,
      { id: 'tool-' + name.replaceAll('.', '-'), load: 'reference', tools: [name] },
      tool.description,
      tool.parameters,
    );
  }
  for (const [id, title, roles, guide, schema] of protocols)
    section(
      title,
      { id, load: 'reference', roles },
      guide,
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', reused: 'ref' }),
    );
  for (const [id, title, guide, schema] of research)
    section(
      title,
      { id, load: 'reference', modes: ['research'] },
      guide,
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', reused: 'ref' }),
    );
  return chapters.join('\n\n') + '\n';
}
