import { usePlanPanelController, type PlanPanelProps } from './plan-panel-controller.js';
import { PlanPanelView } from './plan-panel-view.js';

export function PlanPanel(props: PlanPanelProps) {
  return <PlanPanelBody key={props.task.view.task.id} {...props} />;
}
function PlanPanelBody(props: PlanPanelProps) {
  return <PlanPanelView {...usePlanPanelController(props)} />;
}
