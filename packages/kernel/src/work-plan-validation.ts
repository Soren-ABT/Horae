import type { WorkPlanInput } from '../../contracts/src/delegation.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { WorkProposal } from '../../contracts/src/user-task.js';
import { dependencyOrder } from './dependency-order.js';

export function observedWorkAction(proposal: WorkProposal) {
  switch (proposal.kind) {
    case 'tool': {
      const name = proposal.tool!.name;
      if (name === 'workspace.run' || name === 'objects.assess') return 'VERIFY';
      return /read|search|list|discover/.test(name) ? 'READ' : 'CONTINUE';
    }
    case 'cluster':
      if (proposal.cluster!.kind === 'spawn') return 'DELEGATE';
      return proposal.cluster!.kind === 'merge' ? 'INTEGRATE' : 'CONTINUE';
    case 'request_reasoning':
      return 'CONSULT';
    case 'candidate':
      return 'DELIVER';
    case 'recall':
      return 'READ';
    default:
      return 'CONTINUE';
  }
}

export function validateWorkAssignments(input: WorkPlanInput, criteria: string[]): void {
  const assignments = new Map(input.assignments.map((a) => [a.criterionId, a]));
  if (
    assignments.size !== criteria.length ||
    input.assignments.length !== criteria.length ||
    criteria.some((id) => !assignments.has(id))
  )
    throw new HoraeError(
      'ROOT_OBLIGATION_UNCOVERED',
      'Assign every root condition exactly once, including deferred conditions',
    );

  const works = new Map(input.works.map((work) => [work.id, work]));
  if (works.has('root'))
    throw new HoraeError('WORK_PLAN_ASSIGNMENT', 'The root identifier belongs to the coordinator');
  if (
    works.size !== input.works.length ||
    new Set(input.premises.map((p) => p.id)).size !== input.premises.length ||
    new Set(input.composition.map((c) => c.id)).size !== input.composition.length
  )
    throw new HoraeError(
      'WORK_PLAN_DUPLICATE',
      'Work, premise and check identifiers must be unique',
    );

  for (const assignment of input.assignments) {
    if (
      (assignment.owner === 'WORK' && !assignment.workIds.length) ||
      (assignment.owner === 'DEFERRED' && assignment.workIds.length) ||
      assignment.workIds.some((id) => !works.get(id)?.criterionIds.includes(assignment.criterionId))
    )
      throw new HoraeError(
        'WORK_PLAN_ASSIGNMENT',
        'Work ownership must name a work item covering that condition',
      );
  }
  for (const work of input.works) {
    if (
      work.criterionIds.some((id) => !assignments.get(id)?.workIds.includes(work.id)) ||
      work.dependencies.some((id) => !works.has(id) || id === work.id)
    )
      throw new HoraeError(
        'WORK_PLAN_ASSIGNMENT',
        'Every work condition and dependency must exist in the plan',
      );
  }

  try {
    dependencyOrder(input.works);
  } catch (error) {
    if (error instanceof HoraeError && error.code === 'DEPENDENCY_CYCLE')
      throw new HoraeError('WORK_PLAN_CYCLE', 'Work dependencies must be acyclic');
    throw error;
  }
}
