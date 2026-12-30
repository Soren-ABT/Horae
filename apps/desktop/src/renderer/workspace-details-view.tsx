import { t } from './i18n.js';
import { Activity } from 'react';
import { AGENT_MD_SIGNALS } from '../../../../packages/contracts/src/agent-md.js';
import { ApprovalHistory } from './approval-ui.js';
import { ChatContent } from './features/chat/chat-content.js';
import { UserKnowledge } from './knowledge.js';
import { budgetAmount } from './presentation.js';
import { UserProject } from './project.js';
import { ResearchEvidence } from './research-ui.js';
import { ResourceTaskHandoff } from './resource-task-handoff.js';
import { TaskHandoff } from './task-handoff.js';
import { ToolRulePanel } from './tool-rule-panel.js';
import { RequestContext } from './request-context.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { EditQuestionSettings } from './workspace-access.js';
import { UserWorkingCopy } from './working-copy.js';
import { EvidencePanel } from './workspace.js';
type WorkspaceFilesContentProps = {
  permission: UserWorkspaceController['permission'];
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
      <RequestContext
        key={props.task.view.task.id}
        taskId={props.task.view.task.id}
        revision={props.task.view.task.revision}
      />
      {project && (
        <details className="panel-section" open>
          <summary>{t('项目来源')}</summary>
          <ul>
            {project.roots.map((source) => (
              <li key={source.id}>
                <strong>
                  {source.label}
                  {source.id === project.primaryRootId ? t(' · 主要') : ''}
                </strong>
                <small>{source.path}</small>
                <span>
                  {props.task.projectGrant?.state === 'ACTIVE' &&
                  props.task.projectSnapshot?.id === source.snapshotId
                    ? t('本任务已获准读取此快照')
                    : t('仅项目引用 · 未提供给本任务')}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <EditQuestionSettings {...props} />
      <UserWorkingCopy task={props.task} busy={props.busy} perform={props.perform} />
      <details className="panel-section" open>
        <summary>{t('目标与约束')}</summary>
        <ChatContent text={props.root.goal} />
        {props.root.hardConstraints.length > 0 && (
          <ul>
            {props.root.hardConstraints.map((item) => (
              <li key={item.id}>{item.text}</li>
            ))}
          </ul>
        )}
      </details>
      <InstructionSources manifest={props.manifest} />
      {props.approvals.view && (
        <ApprovalHistory
          task={props.task}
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
      <UserKnowledge task={props.task} busy={props.busy} perform={props.perform} />
    </>
  );
}
type WorkspaceFilesActivityProps = {
  permission: UserWorkspaceController['permission'];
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
  permission: UserWorkspaceController['permission'];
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
                {view.task.status === 'VERIFYING' ? t('查看待审阅候选 ↗') : t('查看当前答复 ↗')}
              </button>
            )}
            <p className="form-note">
              {t('普通答复直接交付。这里列出实际完成的检查，工作副本修改与工具授权单独处理。')}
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
  openPanel: UserWorkspaceController['openPanel'];
};
export function WorkspaceDetailsContent(props: WorkspaceDetailsContentProps) {
  const { view } = props;
  return (
    <>
      <details className="panel-section">
        <summary>{t('模型配置')}</summary>
        <dl className="compact-facts">
          <div>
            <dt>
              {props.taskResources?.preferences.strategy === 'ULTRA' ? t('指挥者') : t('主执行')}
            </dt>
            <dd>{props.root.modelBinding.model}</dd>
          </div>
          {!props.taskResources && (
            <div>
              <dt>{t('连接版本')}</dt>
              <dd>{props.root.modelBinding.connectionRevision}</dd>
            </div>
          )}
          {view.task.budgetUnit === 'modelCalls' && (
            <>
              <div>
                <dt>{t('调用上限')}</dt>
                <dd>{budgetAmount(view, view.budget.limit)}</dd>
              </div>
              <div>
                <dt>{t('已用调用')}</dt>
                <dd>{budgetAmount(view, view.budget.spent)}</dd>
              </div>
            </>
          )}
          <div>
            <dt>{t('输出上限')}</dt>
            <dd>{props.root.maxOutputTokens}</dd>
          </div>
        </dl>
      </details>
      {props.taskResources ? (
        <>
          <ResourceTaskHandoff
            task={props.task}
            open={props.handoffOpen}
            onOpenChange={props.setHandoffOpen}
            snapshot={props.taskResources}
            busy={props.busy}
            perform={props.perform}
            onArtifact={props.onArtifact}
          />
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
  openPanel: UserWorkspaceController['openPanel'];
};
export function WorkspaceDetailsPanel(props: WorkspaceDetailsPanelProps) {
  return <>{props.openedTabs.includes('models') && <WorkspaceDetailsActivity {...props} />}</>;
}

function InstructionSources(props: Pick<WorkspaceFilesContentProps, 'manifest'>) {
  return (
    <details className="panel-section">
      <summary>{t('本轮指令来源')}</summary>
      {props.manifest ? (
        <>
          <p>
            {t('本轮使用的指令模板')} · {props.manifest.templateVersion}
          </p>
          <small>
            {t('输入 v{input} · 契约 v{contract}', {
              input: props.manifest.inputVersion,
              contract: props.manifest.contractVersion,
            })}{' '}
            · Turn {props.manifest.turnId}
          </small>
          <code>{props.manifest.templateHash}</code>
          {props.manifest.agentMd?.selector && (
            <p>
              {props.manifest.agentMd.selector.mode} · {props.manifest.agentMd.selector.role}
              {props.manifest.agentMd.selector.signals?.map(
                (signal) => ' · ' + t(AGENT_MD_SIGNALS[signal]),
              )}
            </p>
          )}
          {props.manifest.agentMd?.packetBytes !== undefined && (
            <p>
              {t('AgentMD 原件合计')}{' '}
              {props.manifest.agentMd.sources
                .reduce((n, source) => n + (source.bytes ?? 0), 0)
                .toLocaleString()}{' '}
              B · {t('本轮正文')}{' '}
              {props.manifest.agentMd.loaded
                .reduce((n, section) => n + section.endByte - section.startByte, 0)
                .toLocaleString()}{' '}
              B ·{' '}
              {t('含目录与标识共 {bytes} B', {
                bytes: props.manifest.agentMd.packetBytes.toLocaleString(),
              })}
            </p>
          )}
          {props.manifest.agentMd?.sources.map((source) => (
            <div key={source.origin}>
              <h3>
                {source.origin === 'builtin' ? t('默认指令') : t('个人指令')} · {source.name}
              </h3>
              <small>{t('版本 {version}', { version: source.hash.slice(0, 12) })}</small>
              <ul>
                {props
                  .manifest!.agentMd!.loaded.filter((s) => s.origin === source.origin)
                  .map((s) => (
                    <li key={s.id}>
                      <strong>{s.title}</strong> <code>{s.id}</code>
                      <small>
                        {
                          {
                            always: t('每轮加载'),
                            when: t('条件命中'),
                            mention: t('显式调用'),
                            heading: t('标题匹配'),
                          }[s.reason]
                        }{' '}
                        · {s.endByte - s.startByte} B
                        {s.nextOffsetBytes !== null ? t(' · 分页节选') : ''}
                      </small>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
          <h3>{t('根条目')}</h3>
          <ul>
            {props.manifest.rootSources.map((source) => (
              <li key={source.kind + source.id}>
                {source.kind} · {source.id}
                <code>{source.textHash}</code>
              </li>
            ))}
          </ul>
          <h3>{t('适用 AGENTS.md')}</h3>
          {props.manifest.projectSources.length ? (
            <ul>
              {props.manifest.projectSources.map((source) => (
                <li key={source.source + source.path}>
                  <strong>{source.path}</strong>
                  <small>
                    {t('作用域')} {source.scopeDirectory || '/'} · {source.source} · {t('授权')} v
                    {source.authorizationVersion}
                  </small>
                  <code>{source.contentHash}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('本轮未加载项目规则。')}</p>
          )}
        </>
      ) : (
        <p>{t('尚未构建本轮指令包。')}</p>
      )}
    </details>
  );
}
