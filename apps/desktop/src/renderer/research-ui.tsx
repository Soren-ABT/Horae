import type {
  ResearchDeliveryAcknowledgment,
  UserResearchView,
} from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { useResearchEvidenceController } from './research-controller.js';
import './research-ui.css';
import { ResearchEvidenceView } from './research-views.js';
type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
export interface ResearchEvidenceProps {
  task: UserTaskView;
  busy: string;
  isPending: (label: string) => boolean;
  perform: Perform;
  onArtifact: (hash: string) => void;
  reviewAck?: ResearchDeliveryAcknowledgment | null;
  onReviewAck?: (ack: ResearchDeliveryAcknowledgment | null) => void;
  onViewChange?: (view: UserResearchView) => void;
}
export function ResearchEvidence(props: ResearchEvidenceProps) {
  return <ResearchEvidenceTask key={props.task.view.task.id} {...props} />;
}
function ResearchEvidenceTask(props: ResearchEvidenceProps) {
  const model = useResearchEvidenceController(props);
  return <ResearchEvidenceView {...model} />;
}
