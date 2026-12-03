import type { GoalAuthority } from '../session-goal.js';
import type { IdleTicketAuthority } from '../idle-ticket.js';
import type { WorkboardAuthority } from '../workboard.js';
import type { TeamMailbox } from '../team-mailbox.js';
import type { WorkflowAuthority } from '../workflow-authority.js';
import type { WorkflowExecution } from '../workflow-execution.js';

interface OrchestrationPorts {
  goals: GoalAuthority;
  idle: IdleTicketAuthority;
  board: WorkboardAuthority;
  team: TeamMailbox;
  workflow: WorkflowAuthority;
  workflowExecution: WorkflowExecution;
}

export const OrchestrationRequests = {
  'orchestration.goal': (ports: OrchestrationPorts, raw?: unknown) => ports.goals.manage(raw),
  'orchestration.board': (ports: OrchestrationPorts, raw?: unknown) => ports.board.manage(raw),
  'orchestration.teamInbox': (ports: OrchestrationPorts, raw?: unknown) => ports.team.read(raw),
  'orchestration.teamTrack': (ports: OrchestrationPorts, raw?: unknown) => ports.team.track(raw),
  'orchestration.workflow': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.workflow.manage(raw),
  'orchestration.workflowClaim': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.workflowExecution.claim(raw),
  'orchestration.workflowInspect': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.workflowExecution.inspect(raw),
  'orchestration.workflowBindAgent': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.workflowExecution.bindAgent(raw),
  'orchestration.workflowObserve': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.workflowExecution.observe(raw),
  'orchestration.goalAdvance': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.goals.advance(raw),
  'orchestration.idleTicket': (ports: OrchestrationPorts, raw?: unknown) => ports.idle.manage(raw),
  'orchestration.idleTick': (ports: OrchestrationPorts, raw?: unknown) => ports.idle.tick(raw),
  'orchestration.idleConsume': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.idle.consume(raw),
  'orchestration.idleRecover': (ports: OrchestrationPorts, raw?: unknown) =>
    ports.idle.recover(raw),
  'orchestration.suspend': (ports: OrchestrationPorts) => [
    ...ports.workflowExecution.suspendForShutdown(),
    ...ports.idle.suspendForShutdown(),
    ...ports.goals.suspendForShutdown(),
    ...ports.team.suspendForShutdown(),
  ],
};
