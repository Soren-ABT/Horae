import { tasksEndpointHandlers } from './ipc-task-core.js';
import { approvalsEndpointHandlers } from './ipc-tasks-approvals.js';
import { collaborationEndpointHandlers } from './ipc-tasks-collaboration.js';
import { learningEndpointHandlers } from './ipc-tasks-learning.js';
import type { DesktopController } from './ipc-types.js';
export function tasksHandlers(
  controller: Pick<
    DesktopController,
    | 'getUserApprovals'
    | 'getApprovalEditPreview'
    | 'configureUserApproval'
    | 'decideUserApproval'
    | 'createAndStartUserTask'
    | 'attemptCreateAndStartUserTask'
    | 'startNetFetch'
    | 'getUserQuestion'
    | 'getSnapshot'
    | 'readDesktop'
    | 'createModelTask'
    | 'createUserTask'
    | 'migrateUserTask'
    | 'getUserCollaborationStages'
    | 'getUserTask'
    | 'backendTasks'
    | 'appendUserMessage'
    | 'submitUserMessage'
    | 'stopUserTask'
    | 'getUserInbox'
    | 'sessionGoal'
    | 'getUserSubmission'
    | 'applyUserInbox'
    | 'editUserInboxQueue'
    | 'startUserTask'
    | 'pauseUserTask'
    | 'resumeUserTask'
    | 'getRuntimeLearning'
    | 'controlMemory'
    | 'reviewExperience'
    | 'publishHarnessPolicy'
    | 'selectHarnessPolicy'
    | 'selectCandidate'
    | 'reconcileUserTask'
    | 'getModelTaskPlan'
    | 'reconcileModelTask'
    | 'createTask'
    | 'runTask'
    | 'cancelTask'
    | 'reviseTask'
    | 'getEvents'
    | 'getArtifact'
    | 'controlTaskArchitecture'
    | 'importModelEntries'
  >,
) {
  return {
    ...approvalsEndpointHandlers(controller),
    ...learningEndpointHandlers(controller),
    ...collaborationEndpointHandlers(controller),
    ...tasksEndpointHandlers(controller),
  };
}
