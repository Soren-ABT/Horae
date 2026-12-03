import { z } from 'zod';
import { GoalCommandSchema } from './session-goal.js';
import { IdleTicketCommandSchema } from './idle-ticket.js';
import { WorkboardCommandSchema } from './workboard.js';
import { TeamCommandSchema } from './team.js';
import { WorkflowCommandSchema } from './workflow.js';

export const OrchestrationCommandSchema = z.discriminatedUnion('resource', [
  z.strictObject({ resource: z.literal('goal'), command: GoalCommandSchema }),
  z.strictObject({ resource: z.literal('idle'), command: IdleTicketCommandSchema }),
  z.strictObject({ resource: z.literal('board'), command: WorkboardCommandSchema }),
  z.strictObject({ resource: z.literal('team'), command: TeamCommandSchema }),
  z.strictObject({ resource: z.literal('workflow'), command: WorkflowCommandSchema }),
]);
