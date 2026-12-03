import type { ReasoningHistoryFields } from '../../contracts/src/reasoning-history-index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';

export type ReasoningSourceIdentity = Pick<
  ReasoningWorkUnit,
  | 'inputVersion'
  | 'contractVersion'
  | 'authorizationVersion'
  | 'ownerEpoch'
  | 'consumer'
  | 'sourceRevisionHash'
  | 'rootModelBinding'
> & { slot: Pick<ReasoningWorkUnit['slot'], 'modelBinding'> };
export type StoredReasoningNavigation = ReasoningHistoryFields & ReasoningSourceIdentity;

const field = (path: string) => `json_extract(json,'$.${path}')`;
const object = (path: string) => `json_type(json,'$.${path}')='object'`;
const outcome = field('dialogue.outcome.kind');
const report = 'dialogue.outcome.report.';

// All paths are fixed here. Large speech, report and intervention bodies never enter the navigation result.
const fields = {
  workUnitId: field('workUnitId'),
  question: field('question'),
  origin: field('origin'),
  state: field('state'),
  waitReason: field('waitReason'),
  phase: field('dialogue.phase'),
  directed: object('dialogue.directed'),
  routing: object('dialogue.directed.routing'),
  independent: field('dialogue.rounds[#-1].independent') + ' IS 1',
  discussion: object('dialogue.discussion'),
  verifying: `${object('dialogue.verification')} AND ${outcome}='CONVERGED'`,
  completion: `CASE WHEN length(${field('dialogue.reportArtifactHash')})>0 AND ${outcome} IN ('CONVERGED','LIMITED') THEN ${outcome} END`,
  limitReason: field(report + 'limitReason'),
  delivered: `length(${field('dialogue.deliveredTurnId')})>0`,
  stageState: field(report + 'stage.state'),
  actionKind: field(report + 'stage.proposal.actionKind'),
  inputVersion: field('inputVersion'),
  contractVersion: field('contractVersion'),
  authorizationVersion: field('authorizationVersion'),
  ownerEpoch: field('ownerEpoch'),
  consumer: field('consumer'),
  sourceRevisionHash: field('sourceRevisionHash'),
  rootModelBinding: field('rootModelBinding'),
  slot: `json_object('modelBinding',${field('slot.modelBinding')})`,
} satisfies Record<keyof StoredReasoningNavigation, string>;

export const REASONING_NAVIGATION_FIELDS =
  'json_object(' +
  Object.entries(fields)
    .map(([name, sql]) => `'${name}',(${sql})`)
    .join(',') +
  ')';
