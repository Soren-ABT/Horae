import {
  useSubagentsPanelController,
  type SubagentsPanelProps,
} from './subagents-panel-controller.js';
import { SubagentsPanelView } from './subagents-panel-view.js';
import { workspaceTaskReadKey } from '../../workspace-read-scope.js';

export function SubagentsPanel(props: SubagentsPanelProps) {
  return <SubagentsPanelBody key={workspaceTaskReadKey(props.task.view.task)} {...props} />;
}
function SubagentsPanelBody(props: SubagentsPanelProps) {
  return <SubagentsPanelView {...useSubagentsPanelController(props)} />;
}
