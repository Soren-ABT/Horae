import { Activity } from 'react';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';
import { useChangesPanelController, type ChangesPanelProps } from './changes-panel-controller.js';
import { ChangesPanelView } from './changes-panel-view.js';
import { taskReadIdentity } from '../../task-read-identity.js';

type Props = ChangesPanelProps & { onOpenFile: (file: WorkspaceFileTab) => void };

export function ChangesPanel(props: Props) {
  return <ChangesPanelBody key={taskReadIdentity(props.task.view.task)} {...props} />;
}
function ChangesPanelBody(props: Props) {
  const model = useChangesPanelController(props);
  return (
    <Activity mode={props.active === false ? 'hidden' : 'visible'}>
      <ChangesPanelView {...model} onOpenFile={props.onOpenFile} />
    </Activity>
  );
}
