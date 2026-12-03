import {
  useSideSummaryCardController,
  type SideSummaryCardProps,
} from './side-summary-card-controller.js';
import { SideSummaryCardView } from './side-summary-card-view.js';

export function SideSummaryCard(props: SideSummaryCardProps) {
  return <SideSummaryCardBody key={props.task.view.task.id} {...props} />;
}
function SideSummaryCardBody(props: SideSummaryCardProps) {
  return <SideSummaryCardView {...useSideSummaryCardController(props)} />;
}
