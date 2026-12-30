import { showTaskHandoff } from './task-mode.js';
import { t } from './i18n.js';
import type { RefObject } from 'react';
import { chatModels } from '../../../../packages/contracts/src/chat-models.js';
import type { UserWorkspaceController } from './user-workspace.js';

type Props = Pick<
  UserWorkspaceController,
  | 'connectionNotice'
  | 'cancelled'
  | 'view'
  | 'resources'
  | 'task'
  | 'clusterStrategy'
  | 'taskResources'
  | 'openSettings'
  | 'openPanel'
  | 'setHandoffOpen'
> & {
  modelTrigger: RefObject<HTMLButtonElement | null>;
};
const labels = { api: '打开模型设置', model: '选择模型' };

export function WorkspaceConnectionNotice(props: Props) {
  const notice = props.connectionNotice;
  if (!notice || props.cancelled || props.view.task.status === 'ACCEPTED') return null;
  const action =
    notice.action === 'model' && props.resources && !chatModels(props.resources).length
      ? 'api'
      : notice.action;
  function open() {
    if (action === 'api') return props.openSettings('models');
    const single = props.taskResources
      ? props.taskResources.preferences.strategy === 'SINGLE'
      : !!props.task.forkModel && !props.clusterStrategy;
    if (props.resources && single) {
      props.modelTrigger.current?.focus();
      props.modelTrigger.current?.click();
      return;
    }
    showTaskHandoff(props);
  }
  return (
    <div className="composer-feedback" role="status">
      {t(notice.text)}
      {action && (
        <button type="button" className="text-button" onClick={open}>
          {t(labels[action])}
        </button>
      )}
    </div>
  );
}
