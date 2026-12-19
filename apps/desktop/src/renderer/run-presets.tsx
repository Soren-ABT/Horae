import { t } from './i18n.js';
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
  PAIRED: '单执行者',
  DELEGATED: '历史协作',
  ULTRA: 'Ultra',
};
export const presetGroups = [
  { id: 'SINGLE', label: '单执行者' },
  { id: 'DELEGATED', label: '历史协作' },
  { id: 'ULTRA', label: 'Ultra' },
  { id: 'REASONING', label: '推理模型' },
] as const;
type PresetGroup = (typeof presetGroups)[number]['id'];
export const presetGroup = (preset: RunPresetVersion): PresetGroup =>
  preset.purpose === 'REASONING'
    ? 'REASONING'
    : preset.collaboration.kind === 'PAIRED'
      ? 'SINGLE'
      : preset.collaboration.kind;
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
    <details className="preset-settings">
      <summary>{t('运行预设')}</summary>
      {group && (
        <header className="settings-section-heading">
          <h2>{t(selected?.label ?? '')}</h2>
          <button
            className="text-button"
            onClick={() => {
              editorGeneration.current++;
              setGroup(null);
              setEditing(undefined);
            }}
          >
            {t('← 全部模式')}
          </button>
        </header>
      )}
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
                <strong>{t(item.label)}</strong>
                {count > 0 && (
                  <span className="preset-mode-count" aria-label={t('{count} 个配置', { count })}>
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
              <Icon name="compose" size={16} /> {t('新建配置')}
            </button>
          </div>
          <div className="preset-list">
            {presets.map((preset) => (
              <article key={preset.id} className="preset-list-item">
                <div>
                  <h2>
                    {preset.name}
                    {navigation.preferences.defaultPresetId === preset.id && (
                      <small>{t('默认')}</small>
                    )}
                  </h2>
                  <p>
                    {preset.primary.modelBinding.model} ·{' '}
                    {preset.purpose === 'REASONING'
                      ? t('任务内推理')
                      : modePresentation(preset.mode).title}
                  </p>
                </div>
                <div className="row-actions">
                  <button
                    className="icon-button"
                    aria-label={t('编辑 {name}', { name: preset.name })}
                    title={t('编辑')}
                    onClick={() => {
                      editorGeneration.current++;
                      setEditing(preset);
                    }}
                  >
                    <Icon name="edit" size={17} />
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
                      {t('设为默认')}
                    </button>
                  )}
                  <button
                    className="text-button danger"
                    disabled={!!busy}
                    onClick={() => void onDelete(preset)}
                  >
                    {t('删除')}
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
    </details>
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
  const kind = reasoning ? 'SINGLE' : group;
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
  const [editingSlot, setEditingSlot] = useState<'primary' | 'role' | null>(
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
    (kind === 'SINGLE' || (roles.length > 0 && clusterReady)) &&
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
      : editingRole
        ? { ...editingRole.model, budgetMicroUsd: primary?.budgetMicroUsd ?? 100 }
        : undefined;
  const modelName = (input: CreateModelTaskInput | null) =>
    input?.priceProfile.model ?? t('选择模型');
  return (
    <div className="preset-editor">
      <div className="preset-editor-heading">
        <button className="text-button" onClick={onBack}>
          {t('← 已保存配置')}
        </button>
        <label className="preset-name">
          <span className="sr-only">{t('预设名称')}</span>
          <input
            value={name}
            maxLength={256}
            onChange={(event) => setName(event.target.value)}
            aria-label={t('预设名称')}
          />
        </label>
      </div>
      <div className="preset-role-flow">
        <button
          className="preset-role-node"
          type="button"
          onClick={() => setEditingSlot('primary')}
          aria-label={reasoning ? t('配置推理模型') : t('配置主执行模型')}
        >
          <Icon name={reasoning ? 'reasoning' : 'activity'} size={24} />
          <span>{reasoning ? t('推理') : t('主执行')}</span>
          <strong>{modelName(primary)}</strong>
        </button>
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
                  aria-label={t('配置角色 {name}', { name: t(role.label) })}
                >
                  <Icon name="cluster" size={22} />
                  <span>{role.label}</span>
                  <strong>{role.model.priceProfile.model}</strong>
                </button>
                <button
                  className="icon-button"
                  type="button"
                  aria-label={t('移除角色 {name}', { name: t(role.label) })}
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
              <span>{t('添加 Agent')}</span>
            </button>
          </div>
          {!clusterReady && (
            <p className="model-reason" role="status">
              {t('集群暂不可用。')}
            </p>
          )}
        </section>
      )}
      {editingSlot && (
        <section className="preset-model-editor" aria-label={t('预设模型配置')}>
          <header>
            <h2>
              {editingSlot === 'primary'
                ? reasoning
                  ? t('推理模型')
                  : t('主执行模型')
                : roleId
                  ? t('编辑 Agent')
                  : t('添加 Agent')}
            </h2>
            <button
              type="button"
              className="icon-button"
              aria-label={t('关闭模型配置')}
              onClick={() => setEditingSlot(null)}
            >
              ×
            </button>
          </header>
          {editingSlot === 'role' && (
            <>
              <label>
                {t('角色名称')}
                <input
                  value={roleLabel}
                  maxLength={128}
                  onChange={(event) => setRoleLabel(event.target.value)}
                  placeholder={t('例如：反例审阅')}
                />
              </label>
              <details className="model-advanced">
                <summary>{t('工具与范围')}</summary>
                <fieldset>
                  <legend className="sr-only">{t('可申请的工具')}</legend>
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
                  {t('允许写路径')}
                  <textarea
                    value={roleWrites}
                    onChange={(event) => setRoleWrites(event.target.value)}
                    rows={2}
                    placeholder={t('每行一个相对路径')}
                  />
                </label>
                <label className="inline-check">
                  <input
                    type="checkbox"
                    checked={roleCanSpawn}
                    onChange={(event) => setRoleCanSpawn(event.target.checked)}
                  />
                  {t('允许继续派发')}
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
            submitLabel={t('使用此模型')}
            onCreate={async (input) => {
              if (editingSlot === 'primary') setPrimary(input);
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
        <summary>{t('运行选项')}</summary>
        <div className="form-columns">
          {!reasoning && (
            <label>
              {t('工作模式')}
              <select
                aria-label={t('工作模式')}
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
            {t('每次推进最多轮数')}
            <input
              type="number"
              min={1}
              max={200}
              value={steps}
              onChange={(event) => setSteps(event.target.value)}
            />
          </label>
          {cluster && (
            <>
              <label>
                {t('并行调用')}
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
                {t('工作包上限')}
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={maxScopes}
                  onChange={(event) => setMaxScopes(Number(event.target.value))}
                />
              </label>
              <label>
                {t('派发深度')}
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
                {t('每工作包轮数')}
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
              {t('允许修改项目目录')}
            </label>
            <label>
              {t('工具动作审批')}
              <select
                value={approvalMode}
                onChange={(event) => setApprovalMode(event.target.value as 'ASK' | 'AUTO')}
              >
                <option value="ASK">{t('请求批准')}</option>
                <option value="AUTO">{t('已授权范围内自动执行')}</option>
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
          {saving ? t('正在保存…') : t('保存配置')}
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
