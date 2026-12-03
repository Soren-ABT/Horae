import { IdentifierSchema } from './protocol-primitives.js';
import { z } from 'zod';

/**
 * Single source of truth for capability names.
 *
 * Capability strings are the permission vocabulary shared by the kernel tool
 * gate, the approval layer and the desktop UI. They used to be naked strings
 * with no registry, which made a missing entry invisible: nothing failed until
 * the runtime refused an action. Every capability the product can grant is
 * listed here, and `tests/capability-catalog.test.ts` fails when the IPC
 * surface drifts from the three hand-maintained switches.
 */
export const CAPABILITY_RISK = z.enum(['READ', 'WRITE', 'EXECUTE', 'NETWORK']);
export type CapabilityRisk = z.infer<typeof CAPABILITY_RISK>;

/** How a capability reaches a task. */
export const CAPABILITY_GRANT = z.enum([
  'runtime', // added automatically when the runtime is bound (no user action)
  'task', // granted by an explicit user action on one task
  'project', // granted once per imported project and inherited (B10)
]);
export type CapabilityGrant = z.infer<typeof CAPABILITY_GRANT>;

export const CAPABILITY_SURFACE = z.enum(['tool', 'setting', 'panel', 'ipc']);
export type CapabilitySurface = z.infer<typeof CAPABILITY_SURFACE>;

export const CapabilityDescriptorSchema = z.strictObject({
  id: IdentifierSchema,
  risk: CAPABILITY_RISK,
  grant: CAPABILITY_GRANT,
  surfaces: z.array(CAPABILITY_SURFACE).min(1).max(4),
  summary: z.string().trim().min(1).max(280),
});
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

const RAW_CAPABILITIES: readonly CapabilityDescriptor[] = [
  {
    id: 'agent.delegate',
    risk: 'EXECUTE',
    grant: 'runtime',
    surfaces: ['tool'],
    summary:
      'Run one bounded read-only subagent using a child budget reserved from this task. It cannot delegate, write files, approve actions or decide the root result. Returns an unverified observation.',
  },
  // --- imported project snapshot (read-only) -------------------------------
  {
    id: 'project.list',
    risk: 'READ',
    grant: 'project',
    surfaces: ['tool'],
    summary: 'List the imported read-only project snapshot.',
  },
  {
    id: 'project.read',
    risk: 'READ',
    grant: 'project',
    surfaces: ['tool'],
    summary: 'Read a file from the imported project snapshot.',
  },
  {
    id: 'project.search',
    risk: 'READ',
    grant: 'project',
    surfaces: ['tool'],
    summary: 'Search the imported project snapshot.',
  },
  // --- read-only runtime capabilities -------------------------------------
  {
    id: 'tools.discover',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'List the tools the current task may call.',
  },
  {
    id: 'context.inspect',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Inspect the compiled context of the current turn.',
  },
  {
    id: 'objects.list',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'List task objects without reading their content.',
  },
  {
    id: 'objects.read',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Read a task object.',
  },
  {
    id: 'objects.assess',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Assess a task object and record the evidence view.',
  },
  {
    id: 'procedures.read',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Read the procedure templates available to the task.',
  },
  // --- working copy --------------------------------------------------------
  {
    id: 'workspace.list',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'List the working copy manifest.',
  },
  {
    id: 'workspace.read',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Read a file from the working copy.',
  },
  {
    id: 'workspace.search',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Search the working copy.',
  },
  {
    id: 'workspace.edit',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Write a file inside the working copy.',
  },
  {
    id: 'workspace.run',
    risk: 'EXECUTE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Run a bounded tool inside the isolated execution environment.',
  },
  {
    id: 'workspace.log',
    risk: 'EXECUTE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Read the log of an execution job.',
  },
  // --- objects and procedures ---------------------------------------------
  // --- change review -------------------------------------------------------
  {
    id: 'change.review',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['panel', 'ipc'],
    // Undo is a write even though listing the change sets is a read: the risk
    // tier describes the strongest effect the capability can produce.
    summary: 'List the working copy change sets and undo one of them.',
  },
  {
    id: 'activity.read',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['panel', 'ipc'],
    summary: 'Read the executed tool calls of a task with their duration and files.',
  },
  {
    id: 'storage.inspect',
    risk: 'READ',
    grant: 'runtime',
    surfaces: ['setting', 'ipc'],
    summary: 'Measure how many bytes each part of the store holds.',
  },
  {
    id: 'objects.transform',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Transform a task object through an approved operation.',
  },
  {
    id: 'procedures.apply',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Apply a procedure template to the task.',
  },
  // --- knowledge and research ---------------------------------------------
  {
    id: 'knowledge.search',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Search one pinned read-only knowledge collection.',
  },
  {
    id: 'knowledge.read',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Read a page of one pinned knowledge collection.',
  },
  {
    id: 'research.read',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Read the research evidence chain of the task.',
  },
  {
    id: 'research.propose',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Propose a research source or finding.',
  },
  {
    id: 'research.patch',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Patch the research evidence chain.',
  },
  {
    id: 'research.check',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Run a research check against the evidence chain.',
  },
  // The evidence-view tools are scoped worker tools, but they are still
  // capability strings the kernel checks, so the catalog must describe them.
  {
    id: 'research.view.read',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Read one frozen evidence view of the task.',
  },
  {
    id: 'research.patch.propose',
    risk: 'WRITE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Propose a patch against one frozen evidence view.',
  },
  // --- execution and network ----------------------------------------------
  {
    id: 'host.exec',
    risk: 'EXECUTE',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Run one allowlisted host command under an explicitly granted root.',
  },
  {
    id: 'net.fetch',
    risk: 'NETWORK',
    grant: 'task',
    surfaces: ['tool'],
    summary: 'Fetch one URL from an explicitly granted domain.',
  },
  {
    id: 'net.search',
    risk: 'NETWORK',
    grant: 'task',
    surfaces: ['tool'],
    summary:
      'Find public web sources with citation URLs and excerpts using the configured search provider.',
  },
  {
    id: 'mcp.catalog',
    risk: 'READ',
    grant: 'task',
    surfaces: ['tool'],
    summary:
      'Read the names or JSON input schema of tools approved for this session on a registered MCP server.',
  },
  {
    id: 'mcp.call',
    risk: 'NETWORK',
    grant: 'task',
    surfaces: ['tool'],
    summary:
      'Call one tool approved for this session on a registered MCP server. Read its input schema with mcp.catalog first.',
  },
  {
    id: 'browser.control',
    risk: 'NETWORK',
    grant: 'runtime',
    surfaces: ['tool'],
    summary:
      'Operate a Horae work-profile page or a user-shared Chrome or Edge tab within this task’s approved origins.',
  },
  {
    id: 'model.generate',
    risk: 'EXECUTE',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Spend budget on a model call.',
  },
  {
    id: 'fixture.produce',
    risk: 'EXECUTE',
    grant: 'runtime',
    surfaces: ['tool'],
    summary: 'Produce a candidate with the deterministic fixture adapter.',
  },
];

export const CAPABILITIES: readonly CapabilityDescriptor[] = Object.freeze(
  RAW_CAPABILITIES.map((value) => CapabilityDescriptorSchema.parse(value)),
);

export const CAPABILITY_IDS: readonly string[] = Object.freeze(
  CAPABILITIES.map((capability) => capability.id),
);

const BY_ID = new Map(CAPABILITIES.map((capability) => [capability.id, capability]));

export function findCapability(id: string): CapabilityDescriptor | undefined {
  return BY_ID.get(id);
}
