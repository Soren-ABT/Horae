import { Activity } from 'react';
import { ApprovalHistory } from './approval-ui.js';
import { ChatContent } from './features/chat/chat-ui.js';
import { UserKnowledge } from './knowledge.js';
import { budgetAmount } from './presentation.js';
import { UserProject } from './project.js';
import { ResearchEvidence } from './research-ui.js';
import { ResourceReviewStatus, ResourceTaskHandoff } from './resource-task-handoff.js';
import { TaskCollaboration } from './task-collaboration.js';
import { TaskHandoff } from './task-handoff.js';
import { ToolRulePanel } from './tool-rule-panel.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { UserWorkingCopy } from './working-copy.js';
import { EvidencePanel } from './workspace.js';
type WorkspaceFilesContentProps = {
  project: UserWorkspaceController['project'];
  task: UserWorkspaceController['task'];
  root: UserWorkspaceController['root'];
  manifest: UserWorkspaceController['manifest'];
  approvals: UserWorkspaceController['approvals'];
  isPending: UserWorkspaceController['isPending'];
  decideApproval: UserWorkspaceController['decideApproval'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
};
export function WorkspaceFilesContent(props: WorkspaceFilesContentProps) {
  const { project } = props;
  return (
    <>
      {project && (
        <details className="panel-section" open>
          <summary>项目来源</summary>
          <ul>
            {project.roots.map((source) => (
              <li key={source.id}>
                <strong>
                  {source.label}
                  {source.id === project.primaryRootId ? ' · 主要' : ''}
                </strong>
                <small>{source.path}</small>
                <span>
                  {props.task.projectGrant?.state === 'ACTIVE' &&
                  props.task.projectSnapshot?.id === source.snapshotId
                    ? '本任务已获准读取此快照'
                    : '仅项目引用 · 未提供给本任务'}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <details className="panel-section" open>
        <summary>目标与约束</summary>
        <ChatContent text={props.root.goal} />
        {props.root.hardConstraints.length > 0 && (
          <ul>
            {props.root.hardConstraints.map((item) => (
              <li key={item.id}>{item.text}</li>
            ))}
          </ul>
        )}
      </details>
      <details className="panel-section" open>
        <summary>本轮指令来源</summary>
        {props.manifest ? (
          <>
            <p>每轮从外部权威状态重建 · 模板 {props.manifest.templateVersion}</p>
            <small>
              输入 v{props.manifest.inputVersion} · 契约 v{props.manifest.contractVersion} · Turn{' '}
              {props.manifest.turnId}
            </small>
            <code>{props.manifest.templateHash}</code>
            <h3>根条目</h3>
            <ul>
              {props.manifest.rootSources.map((source) => (
                <li key={source.kind + source.id}>
                  {source.kind} · {source.id}
                  <code>{source.textHash}</code>
                </li>
              ))}
            </ul>
            <h3>适用 AGENTS.md</h3>
            {props.manifest.projectSources.length ? (
              <ul>
                {props.manifest.projectSources.map((source) => (
                  <li key={source.source + source.path}>
                    <strong>{source.path}</strong>
                    <small>
                      作用域 {source.scopeDirectory || '/'} · {source.source} · 授权 v
                      {source.authorizationVersion}
                    </small>
                    <code>{source.contentHash}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p>本轮未加载项目规则。</p>
            )}
          </>
        ) : (
          <p>尚未构建本轮指令包。</p>
        )}
      </details>
      {props.approvals.view && (
        <ApprovalHistory
          view={props.approvals.view}
          busy={(id) => props.isPending('approval-' + id)}
          onDecision={props.decideApproval}
        />
      )}
      {props.approvals.error && (
        <p className="model-reason" role="alert">
          {props.approvals.error}
        </p>
      )}
      <ToolRulePanel key={props.task.view.task.id} taskId={props.task.view.task.id} />
      <UserProject task={props.task} busy={props.busy} perform={props.perform} />
      <UserWorkingCopy task={props.task} busy={props.busy} perform={props.perform} />
      <UserKnowledge task={props.task} busy={props.busy} perform={props.perform} />
    </>
  );
}
type WorkspaceFilesActivityProps = {
  panel: UserWorkspaceController['panel'];
  project: UserWorkspaceController['project'];
  task: UserWorkspaceController['task'];
  root: UserWorkspaceController['root'];
  manifest: UserWorkspaceController['manifest'];
  approvals: UserWorkspaceController['approvals'];
  isPending: UserWorkspaceController['isPending'];
  decideApproval: UserWorkspaceController['decideApproval'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
};
export function WorkspaceFilesActivity(props: WorkspaceFilesActivityProps) {
  return (
    <Activity mode={props.panel === 'context' ? 'visible' : 'hidden'}>
      <WorkspaceFilesContent {...props} />
    </Activity>
  );
}
type WorkspaceFilesPanelProps = {
  openedTabs: UserWorkspaceController['openedTabs'];
  panel: UserWorkspaceController['panel'];
  project: UserWorkspaceController['project'];
  task: UserWorkspaceController['task'];
  root: UserWorkspaceController['root'];
  manifest: UserWorkspaceController['manifest'];
  approvals: UserWorkspaceController['approvals'];
  isPending: UserWorkspaceController['isPending'];
  decideApproval: UserWorkspaceController['decideApproval'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
};
export function WorkspaceFilesPanel(props: WorkspaceFilesPanelProps) {
  return <>{props.openedTabs.includes('context') && <WorkspaceFilesActivity {...props} />}</>;
}
type WorkspaceAgentsPanelProps = {
  openedTabs: UserWorkspaceController['openedTabs'];
  panel: UserWorkspaceController['panel'];
  view: UserWorkspaceController['view'];
  researchView: UserWorkspaceController['researchView'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  isPending: UserWorkspaceController['isPending'];
  perform: UserWorkspaceController['perform'];
  onArtifact: UserWorkspaceController['onArtifact'];
  setResearchView: UserWorkspaceController['setResearchView'];
  setResearchError: UserWorkspaceController['setResearchError'];
  researchIdentity: UserWorkspaceController['researchIdentity'];
  setResearchAck: UserWorkspaceController['setResearchAck'];
  researchAcknowledgment: UserWorkspaceController['researchAcknowledgment'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
};
export function WorkspaceAgentsPanel(props: WorkspaceAgentsPanelProps) {
  const { view, researchView, candidate } = props;
  return (
    <>
      {props.openedTabs.includes('evidence') && (
        <Activity mode={props.panel === 'evidence' ? 'visible' : 'hidden'}>
          <>
            {(view.task.mode === 'research' || researchView?.policy) && (
              <ResearchEvidence
                task={props.task}
                busy={props.busy}
                isPending={props.isPending}
                perform={props.perform}
                onArtifact={props.onArtifact}
                onViewChange={(value) => {
                  props.setResearchView(value);
                  props.setResearchError('');
                  const identity = props.researchIdentity(value);
                  props.setResearchAck((old) => (old && old.identity === identity ? old : null));
                }}
                reviewAck={props.researchAcknowledgment}
                onReviewAck={(ack) =>
                  props.setResearchAck(
                    ack && researchView && props.task.state.candidate
                      ? {
                          ack,
                          identity: props.researchIdentity(researchView),
                          candidate: props.task.state.candidate.artifactHash,
                        }
                      : null,
                  )
                }
              />
            )}
            <EvidencePanel view={view} onArtifact={props.onArtifact} />
            {props.currentCandidate && candidate && (
              <button
                className="text-button"
                onClick={props.openCandidate}
                disabled={props.isPending(`candidate-artifact:${candidate.artifactHash}`)}
              >
                查看待审阅候选 ↗
              </button>
            )}
            <p className="form-note">
              模型完成、检查通过与人工接受分别记录。人工接受不替代独立正确性证明。
            </p>
          </>
        </Activity>
      )}
    </>
  );
}
type WorkspaceDetailsContentProps = {
  taskResources: UserWorkspaceController['taskResources'];
  root: UserWorkspaceController['root'];
  view: UserWorkspaceController['view'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  onArtifact: UserWorkspaceController['onArtifact'];
  connections: UserWorkspaceController['connections'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  openPanel: UserWorkspaceController['openPanel'];
};
export function WorkspaceDetailsContent(props: WorkspaceDetailsContentProps) {
  const { view } = props;
  return (
    <>
      <details className="panel-section">
        <summary>模型配置</summary>
        <dl className="compact-facts">
          <div>
            <dt>{props.taskResources?.preferences.strategy === 'ULTRA' ? '指挥者' : '主执行'}</dt>
            <dd>{props.root.modelBinding.model}</dd>
          </div>
          {!props.taskResources && (
            <div>
              <dt>连接版本</dt>
              <dd>{props.root.modelBinding.connectionRevision}</dd>
            </div>
          )}
          {view.task.budgetUnit === 'modelCalls' && (
            <>
              <div>
                <dt>调用上限</dt>
                <dd>{budgetAmount(view, view.budget.limit)}</dd>
              </div>
              <div>
                <dt>已用调用</dt>
                <dd>{budgetAmount(view, view.budget.spent)}</dd>
              </div>
            </>
          )}
          <div>
            <dt>输出上限</dt>
            <dd>{props.root.maxOutputTokens}</dd>
          </div>
        </dl>
      </details>
      {props.taskResources ? (
        <>
          <ResourceTaskHandoff
            task={props.task}
            snapshot={props.taskResources}
            busy={props.busy}
            perform={props.perform}
            onArtifact={props.onArtifact}
          />
          <ResourceReviewStatus task={props.task} onArtifact={props.onArtifact} />
        </>
      ) : (
        <>
          <TaskHandoff
            task={props.task}
            connections={props.connections}
            busy={props.busy}
            perform={props.perform}
            onArtifact={props.onArtifact}
            open={props.handoffOpen}
            onOpenChange={props.setHandoffOpen}
          />
          <TaskCollaboration
            task={props.task}
            connections={props.connections}
            busy={props.busy}
            perform={props.perform}
            onArtifact={props.onArtifact}
            open={props.collaborationOpen}
            onOpenChange={props.setCollaborationOpen}
          />
        </>
      )}
      <button className="text-button" onClick={() => props.openPanel('agents')}>
        Ultra →
      </button>
    </>
  );
}
type WorkspaceDetailsActivityProps = {
  panel: UserWorkspaceController['panel'];
  taskResources: UserWorkspaceController['taskResources'];
  root: UserWorkspaceController['root'];
  view: UserWorkspaceController['view'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  onArtifact: UserWorkspaceController['onArtifact'];
  connections: UserWorkspaceController['connections'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  openPanel: UserWorkspaceController['openPanel'];
};
export function WorkspaceDetailsActivity(props: WorkspaceDetailsActivityProps) {
  return (
    <Activity mode={props.panel === 'models' ? 'visible' : 'hidden'}>
      <WorkspaceDetailsContent {...props} />
    </Activity>
  );
}
type WorkspaceDetailsPanelProps = {
  openedTabs: UserWorkspaceController['openedTabs'];
  panel: UserWorkspaceController['panel'];
  taskResources: UserWorkspaceController['taskResources'];
  root: UserWorkspaceController['root'];
  view: UserWorkspaceController['view'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  onArtifact: UserWorkspaceController['onArtifact'];
  connections: UserWorkspaceController['connections'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  openPanel: UserWorkspaceController['openPanel'];
};
export function WorkspaceDetailsPanel(props: WorkspaceDetailsPanelProps) {
  return <>{props.openedTabs.includes('models') && <WorkspaceDetailsActivity {...props} />}</>;
}
