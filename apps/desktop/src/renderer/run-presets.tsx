import { useRef, useState } from 'react';
import type { ConnectionSummary, Mode } from '../shared/types.js';
import type { CreateModelTaskInput } from '../../../../packages/contracts/src/model-task-plan.js';
import type {
  FrozenPresetSlot,
  NavigationSnapshot,
  PresetClusterConfig,
  RunPresetInput,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import { ClusterToolNameSchema } from '../../../../packages/contracts/src/cluster.js';
import { createCallProfile } from '../../../../packages/contracts/src/pricing.js';
import { ModelConfigurationForm } from './model-task.js';
import { modes, modePresentation } from './presentation.js';
import { Icon } from './icons.js';
import { modelSetupError } from './model-setup-error.js';
import './run-presets.css';

export const collaborationLabels = {
  SINGLE: '单执行者',
  PAIRED: '额外审阅',
  DELEGATED: '历史协作',
  ULTRA: 'Ultra',
};
export const presetGroups = [
  { id: 'SINGLE', label: '单执行者' },
  { id: 'PAIRED', label: '额外审阅' },
  { id: 'DELEGATED', label: '历史协作' },
  { id: 'ULTRA', label: 'Ultra' },
  { id: 'REASONING', label: '推理模型' },
] as const;
type PresetGroup = (typeof presetGroups)[number]['id'];
export const presetGroup = (preset: RunPresetVersion): PresetGroup =>
  preset.purpose === 'REASONING' ? 'REASONING' : preset.collaboration.kind;
export const slotInput = (slot: FrozenPresetSlot) => ({
  connectionId: slot.modelBinding.connectionId,
  connectionRevision: slot.modelBinding.connectionRevision,
  priceProfile: slot.priceProfile,
  maxOutputTokens: slot.maxOutputTokens,
});
const editableModel = (slot: FrozenPresetSlot) => ({
  ...slotInput(slot),
  priceProfile:
    slot.priceProfile.unit === 'modelCalls'
      ? slot.priceProfile
      : createCallProfile({
          id: 'calls-' + crypto.randomUUID(),
          provider: slot.modelBinding.provider,
          model: slot.modelBinding.model,
          maxOutputTokens: slot.maxOutputTokens,
        }),
});
const configuration = (slot: FrozenPresetSlot, allowance: number): CreateModelTaskInput => ({
  ...editableModel(slot),
  budgetMicroUsd: slot.priceProfile.unit === 'modelCalls' ? allowance : 100,
});
const modelInput = ({
  connectionId,
  connectionRevision,
  priceProfile,
  maxOutputTokens,
}: CreateModelTaskInput) => ({ connectionId, connectionRevision, priceProfile, maxOutputTokens });

function PresetGlyph({ group }: { group: PresetGroup }) {
  if (group === 'REASONING') return <Icon name="reasoning" size={34} />;
  const points =
    group === 'SINGLE'
      ? [[24, 24]]
      : group === 'PAIRED'
        ? [
            [12, 24],
            [36, 24],
          ]
        : group === 'DELEGATED'
          ? [
              [24, 10],
              [10, 36],
              [38, 36],
            ]
          : [
              [24, 24],
              [24, 5],
              [43, 24],
              [24, 43],
              [5, 24],
            ];
  return (
    <svg width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      {group === 'PAIRED' && <path d="M17 24h14" stroke="currentColor" strokeWidth="1.5" />}
      {group === 'DELEGATED' && (
        <path d="M24 15v8H10v8m14-8h14v8" stroke="currentColor" strokeWidth="1.5" />
      )}
      {group === 'ULTRA' && (
        <path d="M24 10v9m5 5h9m-14 5v9M10 24h9" stroke="currentColor" strokeWidth="1.5" />
      )}
      {points.map(([x, y], i) => (
        <circle
          key={i}
          cx={x}
          cy={y}
          r={group === 'SINGLE' ? 10 : 5}
          stroke="currentColor"
          strokeWidth="1.6"
          fill={group === 'ULTRA' && i === 0 ? 'currentColor' : 'none'}
        />
      ))}
    </svg>
  );
}
export function RunPresetSettings({
  navigation,
  connections,
  busy,
  onSave,
  onDelete,
  onDefault,
  onConnections,
  clusterReady = false,
}: {
  navigation: NavigationSnapshot;
  connections: ConnectionSummary[];
  busy: string;
  onSave: (input: RunPresetInput) => Promise<void>;
  onDelete: (preset: RunPresetVersion) => Promise<void>;
  onDefault: (id: string | null) => Promise<void>;
  onConnections: () => void;
  clusterReady?: boolean;
}) {
  const [group, setGroup] = useState<PresetGroup | null>(null);
  const [editing, setEditing] = useState<RunPresetVersion | null | undefined>(undefined);
  const editorGeneration = useRef(0);
  const selected = group ? presetGroups.find((item) => item.id === group)! : null;
  const presets = navigation.presets.filter((preset) => presetGroup(preset) === group);
  return (
    <section className="preset-settings" aria-label="运行预设">
      <header className="settings-section-heading">
        <h1>{selected?.label ?? '运行预设'}</h1>
        {group && (
          <button
            className="text-button"
            onClick={() => {
              editorGeneration.current++;
              setGroup(null);
              setEditing(undefined);
            }}
          >
            ← 全部模式
          </button>
        )}
      </header>
      {!group ? (
        <div className="preset-mode-grid">
          {presetGroups.map((item) => {
            const count = navigation.presets.filter(
              (preset) => presetGroup(preset) === item.id,
            ).length;
            return (
              <button
                key={item.id}
                type="button"
                className="preset-mode-card"
                data-run-entry={item.id}
                onClick={() => {
                  editorGeneration.current++;
                  setGroup(item.id);
                  setEditing(count ? undefined : null);
                }}
              >
                <span className="preset-mode-glyph">
                  <PresetGlyph group={item.id} />
                </span>
                <strong>{item.label}</strong>
                {count > 0 && (
                  <span className="preset-mode-count" aria-label={count + ' 个配置'}>
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : editing === undefined ? (
        <>
          <div className="preset-list-actions">
            <button
              className="text-button"
              onClick={() => {
                editorGeneration.current++;
                setEditing(null);
              }}
            >
              <Icon name="plus" size={16} /> 新建配置
            </button>
          </div>
          <div className="preset-list">
            {presets.map((preset) => (
              <article key={preset.id} className="preset-list-item">
                <div>
                  <h2>
                    {preset.name}
                    {navigation.preferences.defaultPresetId === preset.id && <small>默认</small>}
                  </h2>
                  <p>
                    {preset.primary.modelBinding.model} ·{' '}
                    {preset.purpose === 'REASONING'
                      ? '任务内推理'
                      : modePresentation(preset.mode).title}
                  </p>
                </div>
                <div className="row-actions">
                  <button
                    className="icon-button"
                    aria-label={'编辑 ' + preset.name}
                    title="编辑"
                    onClick={() => {
                      editorGeneration.current++;
                      setEditing(preset);
                    }}
                  >
                    <Icon name="settings" size={17} />
                  </button>
                  {preset.purpose !== 'REASONING' && (
                    <button
                      className="text-button"
                      disabled={
                        !!busy ||
                        preset.mode === 'reasoning' ||
                        navigation.preferences.defaultPresetId === preset.id
                      }
                      onClick={() => void onDefault(preset.id)}
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    className="text-button danger"
                    disabled={!!busy}
                    onClick={() => void onDelete(preset)}
                  >
                    删除
                  </button>
                </div>
              </article>
            ))}
          </div>
        </>
      ) : (
        <RunPresetEditor
          key={(editing?.id ?? 'new') + ':' + group}
          preset={editing}
          group={group}
          connections={connections}
          busy={busy}
          clusterReady={clusterReady}
          onConnections={onConnections}
          onBack={() => {
            editorGeneration.current++;
            setEditing(undefined);
          }}
          onSave={async (input) => {
            const generation = editorGeneration.current;
            await onSave(input);
            if (generation === editorGeneration.current) setEditing(undefined);
          }}
        />
      )}
    </section>
  );
}

function RunPresetEditor({
  preset,
  group,
  connections,
  busy,
  clusterReady,
  onConnections,
  onBack,
  onSave,
}: {
  preset: RunPresetVersion | null;
  group: PresetGroup;
  connections: ConnectionSummary[];
  busy: string;
  clusterReady: boolean;
  onConnections: () => void;
  onBack: () => void;
  onSave: (input: RunPresetInput) => Promise<void>;
}) {
  const reasoning = group === 'REASONING';
  const [presetId] = useState(() => preset?.id ?? crypto.randomUUID());
  const savingRef = useRef(false);
  const previous = preset?.collaboration;
  const [name, setName] = useState(
    preset?.name ?? presetGroups.find((item) => item.id === group)!.label,
  );
  const [mode, setMode] = useState<Mode>(
    preset?.mode === 'reasoning' ? 'general' : (preset?.mode ?? 'general'),
  );
  const [steps, setSteps] = useState(String(preset?.maxSteps ?? (reasoning ? 12 : 40)));
  const [primary, setPrimary] = useState<CreateModelTaskInput | null>(() =>
    preset ? configuration(preset.primary, preset.budgetMicroUsd) : null,
  );
  const [kind, setKind] = useState<RunPresetInput['collaboration']['kind']>(
    reasoning ? (previous?.kind === 'PAIRED' ? 'PAIRED' : 'SINGLE') : group,
  );
  const [reviewer, setReviewer] = useState<CreateModelTaskInput | null>(() =>
    previous?.kind === 'PAIRED' ? configuration(previous.reviewer, preset!.budgetMicroUsd) : null,
  );
  const [rounds, setRounds] = useState(
    previous?.kind === 'PAIRED' ? Math.min(previous.rounds, reasoning ? 4 : 8) : 1,
  );
  const previousCluster =
    previous && (previous.kind === 'DELEGATED' || previous.kind === 'ULTRA')
      ? previous.cluster
      : null;
  const [roles, setRoles] = useState<PresetClusterConfig['roles']>(
    () =>
      previousCluster?.roles.map(({ slot, ...role }) => ({
        ...role,
        model: editableModel(slot),
      })) ?? [],
  );
  const [editingSlot, setEditingSlot] = useState<'primary' | 'reviewer' | 'role' | null>(
    primary ? null : 'primary',
  );
  const [roleId, setRoleId] = useState<string | null>(null);
  const [roleLabel, setRoleLabel] = useState('');
  const [roleTools, setRoleTools] = useState<PresetClusterConfig['roles'][number]['allowedTools']>(
    [],
  );
  const [roleWrites, setRoleWrites] = useState('');
  const [roleCanSpawn, setRoleCanSpawn] = useState(false);
  const [maxActive, setMaxActive] = useState(previousCluster?.maxActive ?? 2);
  const [maxScopes, setMaxScopes] = useState(previousCluster?.maxScopes ?? 8);
  const [maxDepth, setMaxDepth] = useState(previousCluster?.maxDepth ?? 1);
  const [scopeTurns, setScopeTurns] = useState(previousCluster?.maxTurnsPerScope ?? 16);
  const [workspaceEdits, setWorkspaceEdits] = useState(preset?.permissions.workspaceEdits ?? false);
  const [approvalMode, setApprovalMode] = useState<'ASK' | 'AUTO'>(preset?.approvalMode ?? 'ASK');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const cluster = kind === 'DELEGATED' || kind === 'ULTRA';
  const valid =
    mode !== 'reasoning' &&
    !!primary &&
    !!name.trim() &&
    Number.isInteger(Number(steps)) &&
    Number(steps) >= 1 &&
    Number(steps) <= 200 &&
    (!reasoning || kind !== 'PAIRED' || Number(steps) >= 1 + 2 * rounds) &&
    (kind === 'SINGLE' || (kind === 'PAIRED' ? !!reviewer : roles.length > 0 && clusterReady)) &&
    (!cluster ||
      (Number.isInteger(maxScopes) &&
        maxScopes >= 1 &&
        maxScopes <= 32 &&
        Number.isInteger(scopeTurns) &&
        scopeTurns >= 1 &&
        scopeTurns <= 200));
  const save = async () => {
    if (!valid || !primary || savingRef.current || busy) return;
    let collaboration: RunPresetInput['collaboration'];
    if (kind === 'SINGLE') collaboration = { kind };
    else if (kind === 'PAIRED' && reviewer)
      collaboration = { kind, reviewer: modelInput(reviewer), rounds };
    else if (kind === 'DELEGATED' || kind === 'ULTRA')
      collaboration = {
        kind,
        cluster: {
          strategy: kind,
          roles,
          maxActive,
          maxScopes,
          maxDepth,
          maxTurnsPerScope: scopeTurns,
          providerConcurrency: { openai: maxActive, anthropic: maxActive, google: maxActive },
          protectedRootTurns: 1,
        },
      };
    else return;
    savingRef.current = true;
    setSaveError('');
    setSaving(true);
    try {
      await onSave({
        id: presetId,
        ...(preset ? { expectedRevision: preset.revision } : {}),
        purpose: reasoning ? 'REASONING' : 'TASK',
        name: name.trim(),
        mode,
        primary: modelInput(primary),
        budgetMicroUsd: primary.budgetMicroUsd,
        maxSteps: Number(steps),
        permissions: { workspaceEdits: reasoning ? false : workspaceEdits },
        approvalMode: reasoning ? 'ASK' : approvalMode,
        collaboration,
      });
    } catch (error) {
      setSaveError(modelSetupError(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const editingRole = roleId ? roles.find((role) => role.id === roleId) : undefined;
  const openRole = (role?: PresetClusterConfig['roles'][number]) => {
    setRoleId(role?.id ?? null);
    setRoleLabel(role?.label ?? '');
    setRoleTools(role?.allowedTools ?? []);
    setRoleWrites(role?.writePaths.join('\n') ?? '');
    setRoleCanSpawn(role?.canSpawn ?? false);
    setEditingSlot('role');
  };
  const currentConfig =
    editingSlot === 'primary'
      ? primary
      : editingSlot === 'reviewer'
        ? reviewer
        : editingRole
          ? { ...editingRole.model, budgetMicroUsd: primary?.budgetMicroUsd ?? 100 }
          : undefined;
  const modelName = (input: CreateModelTaskInput | null) => input?.priceProfile.model ?? '选择模型';
  return (
    <div className="preset-editor">
      <div className="preset-editor-heading">
        <button className="text-button" onClick={onBack}>
          ← 已保存配置
        </button>
        <label className="preset-name">
          <span className="sr-only">预设名称</span>
          <input
            value={name}
            maxLength={256}
            onChange={(event) => setName(event.target.value)}
            aria-label="预设名称"
          />
        </label>
      </div>
      {reasoning && (
        <div className="preset-reasoning-kind" role="group" aria-label="推理执行方式">
          <button type="button" aria-pressed={kind === 'SINGLE'} onClick={() => setKind('SINGLE')}>
            <PresetGlyph group="SINGLE" />
            <span>单模型</span>
          </button>
          <button type="button" aria-pressed={kind === 'PAIRED'} onClick={() => setKind('PAIRED')}>
            <PresetGlyph group="PAIRED" />
            <span>多模型审阅</span>
          </button>
        </div>
      )}
      <div className="preset-role-flow">
        <button
          className="preset-role-node"
          type="button"
          onClick={() => setEditingSlot('primary')}
          aria-label={reasoning ? '配置推理模型' : '配置主执行模型'}
        >
          <Icon name={reasoning ? 'reasoning' : 'activity'} size={24} />
          <span>{reasoning ? '推理' : '主执行'}</span>
          <strong>{modelName(primary)}</strong>
        </button>
        {kind === 'PAIRED' && (
          <>
            <span className="preset-flow-arrow" aria-hidden="true">
              ⇄
            </span>
            <button
              className="preset-role-node"
              type="button"
              onClick={() => setEditingSlot('reviewer')}
              aria-label={reasoning ? '配置批判模型' : '配置审阅模型'}
            >
              <Icon name="shield" size={24} />
              <span>{reasoning ? '批判' : '审阅'}</span>
              <strong>{modelName(reviewer)}</strong>
            </button>
          </>
        )}
      </div>
      {cluster && (
        <section className="preset-cluster-roles">
          <div className="preset-role-flow">
            {roles.map((role) => (
              <div className="preset-role-item" key={role.id}>
                <button
                  className="preset-role-node"
                  type="button"
                  onClick={() => openRole(role)}
                  aria-label={'配置角色 ' + role.label}
                >
                  <Icon name="cluster" size={22} />
                  <span>{role.label}</span>
                  <strong>{role.model.priceProfile.model}</strong>
                </button>
                <button
                  className="icon-button"
                  type="button"
                  aria-label={'移除角色 ' + role.label}
                  onClick={() => setRoles((old) => old.filter((item) => item.id !== role.id))}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className="preset-role-add"
              type="button"
              disabled={roles.length >= 8}
              onClick={() => openRole()}
            >
              <Icon name="plus" size={22} />
              <span>添加 Agent</span>
            </button>
          </div>
          {!clusterReady && (
            <p className="model-reason" role="status">
              集群暂不可用。
            </p>
          )}
        </section>
      )}
      {editingSlot && (
        <section className="preset-model-editor" aria-label="预设模型配置">
          <header>
            <h2>
              {editingSlot === 'primary'
                ? reasoning
                  ? '推理模型'
                  : '主执行模型'
                : editingSlot === 'reviewer'
                  ? reasoning
                    ? '批判模型'
                    : '审阅模型'
                  : roleId
                    ? '编辑 Agent'
                    : '添加 Agent'}
            </h2>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭模型配置"
              onClick={() => setEditingSlot(null)}
            >
              ×
            </button>
          </header>
          {editingSlot === 'role' && (
            <>
              <label>
                角色名称
                <input
                  value={roleLabel}
                  maxLength={128}
                  onChange={(event) => setRoleLabel(event.target.value)}
                  placeholder="例如：反例审阅"
                />
              </label>
              <details className="model-advanced">
                <summary>工具与范围</summary>
                <fieldset>
                  <legend className="sr-only">可申请的工具</legend>
                  <div className="tool-check-grid">
                    {ClusterToolNameSchema.options.map((tool) => (
                      <label key={tool}>
                        <input
                          type="checkbox"
                          checked={roleTools.includes(tool)}
                          onChange={(event) =>
                            setRoleTools((old) =>
                              event.target.checked
                                ? [...old, tool]
                                : old.filter((item) => item !== tool),
                            )
                          }
                        />
                        {tool}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label>
                  允许写路径
                  <textarea
                    value={roleWrites}
                    onChange={(event) => setRoleWrites(event.target.value)}
                    rows={2}
                    placeholder="每行一个相对路径"
                  />
                </label>
                <label className="inline-check">
                  <input
                    type="checkbox"
                    checked={roleCanSpawn}
                    onChange={(event) => setRoleCanSpawn(event.target.checked)}
                  />
                  允许继续派发
                </label>
              </details>
            </>
          )}
          <ModelConfigurationForm
            key={editingSlot + ':' + (roleId ?? 'new')}
            connections={connections}
            busy={busy}
            hideTaskTitle
            {...(currentConfig ? { initialConfiguration: currentConfig } : {})}
            {...(editingSlot === 'primary'
              ? {}
              : {
                  fixedBudgetMicroUsd: primary?.budgetMicroUsd ?? 100,
                  fixedBudgetUnit: 'modelCalls' as const,
                })}
            canSubmit={editingSlot !== 'role' || !!roleLabel.trim()}
            onConnections={onConnections}
            submitLabel="使用此模型"
            onCreate={async (input) => {
              if (editingSlot === 'primary') setPrimary(input);
              else if (editingSlot === 'reviewer') setReviewer(input);
              else {
                const role = {
                  id: roleId ?? crypto.randomUUID(),
                  label: roleLabel.trim(),
                  model: modelInput(input),
                  allowedTools: roleTools,
                  writePaths: roleWrites
                    .split('\n')
                    .map((value) => value.trim())
                    .filter(Boolean),
                  canSpawn: roleCanSpawn,
                };
                setRoles((old) =>
                  roleId ? old.map((item) => (item.id === roleId ? role : item)) : [...old, role],
                );
              }
              setEditingSlot(null);
            }}
          />
        </section>
      )}
      <details className="model-advanced preset-runtime-options">
        <summary>运行选项</summary>
        <div className="form-columns">
          {!reasoning && (
            <label>
              工作模式
              <select
                aria-label="工作模式"
                value={mode}
                onChange={(event) => setMode(event.target.value as Mode)}
              >
                {modes.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            每次推进最多轮数
            <input
              type="number"
              min={1}
              max={200}
              value={steps}
              onChange={(event) => setSteps(event.target.value)}
            />
          </label>
          {kind === 'PAIRED' && (
            <label>
              审阅修订轮数
              <select
                aria-label="审阅修订轮数"
                value={rounds}
                onChange={(event) => setRounds(Number(event.target.value))}
              >
                {Array.from({ length: reasoning ? 4 : 8 }, (_, i) => (
                  <option key={i + 1} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
              </select>
            </label>
          )}
          {cluster && (
            <>
              <label>
                并行调用
                <select
                  value={maxActive}
                  onChange={(event) => setMaxActive(Number(event.target.value))}
                >
                  {[2, 3, 4].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                工作包上限
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={maxScopes}
                  onChange={(event) => setMaxScopes(Number(event.target.value))}
                />
              </label>
              <label>
                派发深度
                <select
                  value={maxDepth}
                  onChange={(event) => setMaxDepth(Number(event.target.value))}
                >
                  {[1, 2, 3].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                每工作包轮数
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={scopeTurns}
                  onChange={(event) => setScopeTurns(Number(event.target.value))}
                />
              </label>
            </>
          )}
        </div>
        {!reasoning && (
          <>
            <label className="inline-check">
              <input
                type="checkbox"
                checked={workspaceEdits}
                onChange={(event) => setWorkspaceEdits(event.target.checked)}
              />
              允许修改项目目录
            </label>
            <label>
              工具动作审批
              <select
                value={approvalMode}
                onChange={(event) => setApprovalMode(event.target.value as 'ASK' | 'AUTO')}
              >
                <option value="ASK">请求批准</option>
                <option value="AUTO">已授权范围内自动执行</option>
              </select>
            </label>
          </>
        )}
      </details>
      <div className="settings-actions">
        <button
          className="primary-button"
          disabled={!valid || !!busy || saving || !!editingSlot}
          onClick={() => void save()}
        >
          {saving ? '正在保存…' : '保存配置'}
        </button>
      </div>
      {saveError && (
        <p className="model-reason" role="alert">
          {saveError}
        </p>
      )}
    </div>
  );
}
