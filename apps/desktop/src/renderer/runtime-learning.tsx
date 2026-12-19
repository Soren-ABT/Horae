import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import './runtime-learning.css';
import type { MemoryControl } from '../../../../packages/contracts/src/memory-control.js';
import { ProcedureValidationCaseSchema } from '../../../../packages/contracts/src/procedures.js';
import {
  BASELINE_POLICY,
  type RuntimeLearningView,
  type ExperienceAction,
} from '../../../../packages/contracts/src/runtime-learning.js';
export function RuntimeLearning({ taskId, revision }: { taskId: string; revision: number }) {
  const [view, setView] = useState<RuntimeLearningView | null>(null);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [policy, setPolicy] = useState(''),
    [experimental, setExperimental] = useState(false);
  const [manifest, setManifest] = useState(
    JSON.stringify({ ...BASELINE_POLICY, name: t('我的实验策略') }, null, 2),
  );
  useEffect(() => {
    let current = true;
    void window.horae.getRuntimeLearning({ taskId }).then(
      (v) => {
        if (current) setView(v);
      },
      (e) => {
        if (current) setError(String(e));
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, revision]);
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      setView(await window.horae.getRuntimeLearning({ taskId }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const review = (action: ExperienceAction) =>
    void act(() =>
      window.horae.reviewExperience({ taskId, expectedRevision: view!.revision, action }),
    );
  const memoryAction = (action: MemoryControl['action']) =>
    void act(async () => {
      const result = await window.horae.controlMemory({
        taskId,
        expectedRevision: view!.revision,
        action,
      });
      if (result.procedureDetail) setProcedure(result.procedureDetail);
      if (result.procedureCase) setProcedureCase(result.procedureCase);
      if (result.sourceDetail && action.kind === 'READ_SOURCE') {
        setSource(result.sourceDetail);
        setSourceRequest(action);
      }
    });
  const [procedure, setProcedure] = useState<unknown>(null);
  const [validationInput, setValidationInput] = useState('');
  const [validationScope, setValidationScope] = useState('');
  const [procedureCase, setProcedureCase] =
    useState<RuntimeLearningView['procedureCase']>(undefined);
  const [source, setSource] = useState<RuntimeLearningView['sourceDetail'] | null>(null);
  const [sourceRequest, setSourceRequest] = useState<Extract<
    MemoryControl['action'],
    { kind: 'READ_SOURCE' }
  > | null>(null);
  if (!view) return <p role="status">{error || t('正在读取经验与策略…')}</p>;
  const current = view.policies.find((p) => p.hash === view.currentPolicyHash);
  const next = view.policies.find((p) => p.hash === view.nextPolicyHash);
  return (
    <div className="runtime-learning">
      <h2>{t('经验与策略')}</h2>
      {error && <p role="alert">{error}</p>}
      <MemoryUsage view={view} />
      <section>
        <h3>{t('任务记忆与整理')}</h3>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => memoryAction({ kind: 'MAINTAIN' })}
        >
          {t('整理已结算经验')}
        </button>
        {view.memories?.map((m) => (
          <details key={m.id}>
            <summary>
              {m.key} ·{' '}
              {m.retrievalState === 'ARCHIVED'
                ? t('已归档')
                : m.state === 'ACTIVE'
                  ? t('当前记忆')
                  : t('已撤回')}
            </summary>
            <p style={{ whiteSpace: 'pre-wrap' }}>{m.content}</p>
            <pre>
              {JSON.stringify(
                {
                  version: m.version,
                  conditions: m.conditions,
                  details: m.details,
                  sources: m.sourceBindings,
                  dependencies: m.dependencies,
                },
                null,
                2,
              )}
            </pre>
            {m.sourceBindings?.map((s, i) => (
              <button
                className="text-button"
                key={`${s.id}:${i}`}
                disabled={busy}
                onClick={() =>
                  memoryAction({
                    kind: 'READ_SOURCE',
                    memoryId: m.id,
                    memoryVersion: m.version,
                    sourceIndex: i,
                    offsetBytes: 0,
                    maxBytes: 4096,
                  })
                }
              >
                {t('查看来源片段 {number}', { number: i + 1 })}
              </button>
            ))}
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                memoryAction({
                  kind: m.retrievalState === 'ARCHIVED' ? 'RESTORE' : 'ARCHIVE',
                  target: 'TASK',
                  memoryId: m.id,
                  expectedVersion: m.version,
                })
              }
            >
              {m.retrievalState === 'ARCHIVED' ? t('恢复默认召回') : t('归档')}
            </button>
            {(m.kind === 'PROCEDURE' || m.details?.preference?.scope === 'USER_DEFAULT') && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() =>
                  review({
                    action: 'PROPOSE',
                    target: 'PERSONAL',
                    memoryId: m.id,
                    memoryVersion: m.version,
                    key: m.key,
                    expectedVersion:
                      view.project.personal?.entries.find((e) => e.key === m.key)?.version ?? null,
                  })
                }
              >
                {t('提议为个人经验')}
              </button>
            )}
          </details>
        ))}
        <details>
          <summary>{t('整理作业')}</summary>
          <pre>{JSON.stringify(view.maintenance, null, 2)}</pre>
        </details>
        {!!source && (
          <details open>
            <summary>{t('实际读取的来源片段')}</summary>
            <pre>{JSON.stringify(source, null, 2)}</pre>
            {sourceRequest && (
              <button
                className="text-button"
                disabled={busy || source.nextOffsetBytes === null}
                onClick={() => {
                  if (source.nextOffsetBytes !== null)
                    memoryAction({ ...sourceRequest, offsetBytes: source.nextOffsetBytes });
                }}
              >
                {t('下一段来源')}
              </button>
            )}
          </details>
        )}
      </section>
      <section>
        <h3>{t('过程经验')}</h3>
        {view.procedures?.map((p) => (
          <article key={p.version}>
            <h4>
              {p.title} ·{' '}
              {p.state === 'PUBLISHED'
                ? p.validationLevel === 'INDEPENDENT_CASES_V1'
                  ? t('已通过独立用例')
                  : t('已发布（旧验证）')
                : t('候选')}
            </h4>
            <p>{p.conditions.map((c) => `${c.name}=${c.value}`).join('；')}</p>
            <button
              className="text-button"
              disabled={busy}
              onClick={() => memoryAction({ kind: 'READ_PROCEDURE', version: p.version })}
            >
              {t('查看版本与实测结果')}
            </button>
            {p.state === 'CANDIDATE' && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() => memoryAction({ kind: 'PUBLISH_PROCEDURE', version: p.version })}
              >
                {t('发布已验证过程')}
              </button>
            )}
          </article>
        ))}
        {!!procedure && (
          <details open>
            <summary>{t('过程详情')}</summary>
            <pre>{JSON.stringify(procedure, null, 2)}</pre>
          </details>
        )}
        <details>
          <summary>{t('预先登记验证用例')}</summary>
          <p>
            {t(
              '在首次试用前登记任务族、确切输入和预期通过或拒用结果。 工作区过程还需指定预期行为产物。登记后返回的用例版本可用于本任务的过程调用。',
            )}
          </p>
          <label>
            {t('Worker 范围，留空用于 root')}
            <input value={validationScope} onChange={(e) => setValidationScope(e.target.value)} />
          </label>
          <label>
            {t('验证用例 JSON')}
            <textarea
              rows={8}
              value={validationInput}
              onChange={(e) => setValidationInput(e.target.value)}
              placeholder='{"family":"new-numeric-task","expected":"PASS","call":{"name":"procedures.apply","arguments":{}}}'
            />
          </label>
          <button
            className="text-button"
            disabled={busy || !validationInput.trim()}
            onClick={() =>
              void act(async () => {
                const validation = ProcedureValidationCaseSchema.parse(JSON.parse(validationInput));
                const result = await window.horae.controlMemory({
                  taskId,
                  expectedRevision: view.revision,
                  action: {
                    kind: 'REGISTER_PROCEDURE_CASE',
                    scopeId: validationScope.trim() || null,
                    validation,
                  },
                });
                setProcedureCase(result.procedureCase);
              })
            }
          >
            {t('登记用例')}
          </button>
          {procedureCase && (
            <p role="status">
              {t('已登记 {family}，预期{outcome}。 用例版本', {
                family: procedureCase.family,
                outcome: procedureCase.expected === 'PASS' ? t('通过') : t('拒用'),
              })}{' '}
              <code>{procedureCase.caseHash}</code>
            </p>
          )}
        </details>
      </section>
      <section>
        <h3>{t('项目与个人经验')}</h3>
        <p>
          {view.project.projectId
            ? t('同项目且具有读取权限的任务可使用已接纳经验。')
            : t('绑定项目后，可审阅并共享任务提出的经验。')}
        </p>
        {[...view.project.proposals, ...(view.project.personal?.proposals ?? [])].map((p) => (
          <article key={p.proposalId}>
            <h4>
              {p.key} · {p.target === 'PERSONAL' ? t('个人') : t('项目')} · {p.kind} ·{' '}
              {p.status === 'CONFLICTED' ? t('版本冲突') : t('待审阅')}
            </h4>
            <p style={{ whiteSpace: 'pre-wrap' }}>{p.content}</p>
            <p>
              {t('来源：{scope} · {count} 项原件', {
                scope: p.sourceScopeId ?? t('主执行者'),
                count: p.sourceRefs.length,
              })}
            </p>
            <details>
              <summary>{t('来源与适用条件')}</summary>
              <pre>
                {JSON.stringify(
                  {
                    sources: p.sourceRefs,
                    snapshot: p.snapshotHash,
                    environment: p.environmentHash,
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
            <button
              className="text-button"
              disabled={busy || p.status === 'CONFLICTED'}
              onClick={() =>
                review({ action: 'ACCEPT', proposalId: p.proposalId, proposalHash: p.proposalHash })
              }
            >
              {t('接纳经验')}
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                review({
                  action: 'REJECT',
                  proposalId: p.proposalId,
                  proposalHash: p.proposalHash,
                  reason: '用户拒绝共享',
                })
              }
            >
              {t('拒绝')}
            </button>
          </article>
        ))}
        {(
          view.sharedMemories ?? [
            ...view.project.entries,
            ...(view.project.personal?.entries ?? []),
          ]
        ).map((e) => (
          <article key={e.id}>
            <h4>
              {e.key} · {e.target === 'PERSONAL' ? t('个人') : t('项目')} {t(' · 已接纳')}
            </h4>
            <p style={{ whiteSpace: 'pre-wrap' }}>{e.content}</p>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                memoryAction({
                  kind: e.retrievalState === 'ARCHIVED' ? 'RESTORE' : 'ARCHIVE',
                  target: e.target === 'PERSONAL' ? 'PERSONAL' : 'PROJECT',
                  memoryId: e.id,
                  expectedVersion: e.version,
                })
              }
            >
              {e.retrievalState === 'ARCHIVED' ? t('恢复默认召回') : t('归档')}
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                review({
                  action: 'RETIRE',
                  entryId: e.id,
                  expectedVersion: e.version,
                  reason: '用户停用经验',
                })
              }
            >
              {t('停用经验')}
            </button>
          </article>
        ))}
        {!view.project.entries.length && !view.project.proposals.length && (
          <p>{t('暂无可用项目经验。')}</p>
        )}
        {!!view.project.omitted.length && (
          <details>
            <summary>
              {t('{count} 项经验因来源或条件变化停止召回', { count: view.project.omitted.length })}
            </summary>
            <pre>{JSON.stringify(view.project.omitted, null, 2)}</pre>
          </details>
        )}
      </section>
      <section>
        <h3>{t('运行策略')}</h3>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => memoryAction({ kind: 'CREATE_V4_POLICY' })}
        >
          {t('创建 v4 记忆学习实验策略')}
        </button>
        <p>
          {t('本轮：{current}。下次新运行：{next}。', {
            current: current?.manifest.name ?? t('基线'),
            next: next?.manifest.name ?? t('默认策略'),
          })}
        </p>
        <p>{t('继续暂停的运行会保留原策略。新选择在下次新运行生效。')}</p>
        <label>
          {t('策略版本')}{' '}
          <select value={policy} onChange={(e) => setPolicy(e.target.value)}>
            <option value="">{t('选择版本')}</option>
            {view.policies.map((p) => (
              <option key={p.hash} value={p.hash}>
                {p.manifest.name} ·{' '}
                {p.state === 'EXPERIMENTAL'
                  ? t('实验')
                  : p.state === 'VALIDATED'
                    ? t('已验证')
                    : t('基线')}{' '}
                · {p.hash.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={experimental}
            onChange={(e) => setExperimental(e.target.checked)}
          />
          {t('允许本任务使用实验策略')}
        </label>
        <button
          className="text-button"
          disabled={busy || !policy}
          onClick={() =>
            void act(() =>
              window.horae.selectHarnessPolicy({
                taskId,
                expectedRevision: view.revision,
                policyHash: policy,
                allowExperimental: experimental,
              }),
            )
          }
        >
          {t('用于下次新运行')}
        </button>
        <details>
          <summary>{t('创建实验策略')}</summary>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => memoryAction({ kind: 'CREATE_V5_POLICY' })}
          >
            {t('基于当前上下文与记忆配置创建协作 v5')}
          </button>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => memoryAction({ kind: 'CREATE_V6_POLICY' })}
          >
            {t('创建工具与记忆实验 v6')}
          </button>
          <p>{t('编辑上下文、记忆与调度参数。新版本需明确选择，默认配置须通过独立确认实验。')}</p>
          <label>
            {t('策略配置')}
            <textarea
              aria-label={t('策略配置')}
              spellCheck={false}
              rows={18}
              value={manifest}
              onChange={(e) => setManifest(e.target.value)}
            />
          </label>
          <button
            className="text-button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const p = await window.horae.publishHarnessPolicy({
                  manifest: JSON.parse(manifest),
                });
                setPolicy(p.hash);
              })
            }
          >
            {t('保存实验版本')}
          </button>
        </details>
      </section>
      <details>
        <summary>{t('近期决策记录')}</summary>
        <pre>{JSON.stringify(view.trace, null, 2)}</pre>
      </details>
    </div>
  );
}

function MemoryUsage({ view }: { view: RuntimeLearningView }) {
  return (
    <>
      {view.costs && (
        <p>
          {t('求解 {solve} · 记忆维护 {memory} · 离线搜索 {search}（{unit}）', {
            solve: view.costs.solving,
            memory: view.costs.memoryMaintenance,
            search: view.costs.offlineSearch,
            unit: view.costs.unit,
          })}
        </p>
      )}
      <section>
        <h3>{t('本轮记忆使用')}</h3>
        <p>
          {t('{exposures} 次实际带入，{applications} 次声明采用。', {
            exposures: view.memoryFeedback?.exposures.length ?? 0,
            applications: view.memoryFeedback?.applications.length ?? 0,
          })}
        </p>
        {view.memoryFeedback?.applications.map((a) => (
          <article key={a.id}>
            <h4>
              {a.kind === 'memory-case' ? t('跨项目借用') : t('采用经验')} · {a.memoryId}
            </h4>
            <p>{a.intendedAction}</p>
            <details>
              <summary>{t('条件、结果与反馈')}</summary>
              <pre>
                {JSON.stringify(
                  {
                    version: a.version,
                    sourceProject: a.sourceProjectId,
                    sourceTask: a.sourceTaskId,
                    conditions: a.conditions,
                    unknown: a.unknownConditions,
                    differences: a.conditionDifferences,
                    calibration: a.calibrationActions,
                    outcomes: a.outcomes,
                    feedback: a.feedback,
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
          </article>
        ))}
        <details>
          <summary>{t('实际带入的片段与团队比较')}</summary>
          <pre>
            {JSON.stringify(
              {
                exposures: view.memoryFeedback?.exposures,
                comparisons: view.memoryFeedback?.comparisons,
                comparisonExperiences: view.memoryFeedback?.comparisonExperiences,
              },
              null,
              2,
            )}
          </pre>
        </details>
      </section>
    </>
  );
}
