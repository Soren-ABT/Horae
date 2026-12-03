import { Engine } from '../engine.js';
import { GetUserCollaborationStagesInputSchema } from '../../../contracts/src/user-task.js';

export interface CollaborationRequestsPorts {
  engine: Pick<
    Engine,
    'clusterNext' | 'clusterObserve' | 'userCluster' | 'userCollaborationStages'
  >;
}

export const CollaborationRequests = {
  'cluster.next': async (ports: CollaborationRequestsPorts, payload?: unknown) =>
    ports.engine.clusterNext(payload),
  'cluster.observe': async (ports: CollaborationRequestsPorts, payload?: unknown) =>
    ports.engine.clusterObserve(payload),
  'control.userCluster': async (ports: CollaborationRequestsPorts, payload?: unknown) =>
    ports.engine.userCluster(payload),
  'control.userCollaborationStages': async (ports: CollaborationRequestsPorts, payload?: unknown) =>
    ports.engine.userCollaborationStages(GetUserCollaborationStagesInputSchema.parse(payload)),
};
