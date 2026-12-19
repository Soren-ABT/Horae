import { useState } from 'react';
import { chatModels } from '../../../../../../packages/contracts/src/chat-models.js';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
  UltraRole,
} from '../../../../../../packages/contracts/src/model-resources.js';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { chatModelLabel, collaborationIcon } from '../../resource-composer.js';
import { ChatModelList } from './chat-model-list.js';

type Mode = 'SINGLE' | 'ULTRA';
export type ActiveTaskPicker = {
  catalog: ModelResourceCatalog;
  label: string;
  selectedId: string | null;
  updatedId?: string;
  locked: boolean;
  select: (id: string) => void;
  switchMode?: (target: Mode, id: string) => void;
};

// A live task may only switch roles with models from its own snapshot which remain authorized.
function roleChoices(
  snapshot: TaskResourceSnapshot,
  catalog: ModelResourceCatalog,
  role: UltraRole,
) {
  const allowed = catalog.pools.find((pool) => pool.role === role && pool.enabled);
  const frozen = snapshot.pools.find((pool) => pool.role === role);
  return chatModels(catalog).filter(
    ({ model, api }) =>
      allowed?.members.some((m) => m.modelEntryId === model.id) &&
      frozen?.members.some(
        (m) =>
          m.modelEntryId === model.id &&
          m.apiConnectionId === api.id &&
          m.apiRevision === api.revision &&
          m.modelRevision === model.revision,
      ),
  );
}

export function TaskModelPicker({
  picker,
  snapshot,
  mode,
  close,
}: {
  picker: ActiveTaskPicker;
  snapshot: TaskResourceSnapshot | null | undefined;
  mode: boolean;
  close: () => void;
}) {
  const { catalog, locked, selectedId } = picker;
  const current = snapshot?.preferences.strategy ?? 'SINGLE';
  const [target, setTarget] = useState(current);
  const [proposal, setProposal] = useState('');
  const switching = mode && target !== current;
  const commander = target === 'ULTRA';
  const choices =
    snapshot && (switching || commander)
      ? roleChoices(snapshot, catalog, commander ? 'COMMANDER' : snapshot.preferences.executorPool)
      : chatModels(catalog);
  const noExecutor =
    !!snapshot &&
    switching &&
    commander &&
    !roleChoices(snapshot, catalog, 'LARGE_EXECUTOR').length;
  const confirm = (id: string) => {
    close();
    if (switching) picker.switchMode?.(target, id);
    else if (id !== selectedId) picker.select(id);
  };
  const chosen = choices.find(({ model }) => model.id === proposal);
  const updated =
    !mode && picker.updatedId && choices.find(({ model }) => model.id === picker.updatedId);
  const unavailable = switching ? !picker.switchMode || noExecutor : locked;
  const heading = switching
    ? t('切换后的{role}', { role: commander ? t('指挥者') : t('执行者') })
    : commander
      ? t('指定指挥者')
      : t('选择模型');
  return (
    <>
      {mode && (
        <div className="picker-modes" role="group" aria-label={t('协作方式')}>
          {(['SINGLE', 'ULTRA'] as const).map((strategy) => (
            <button
              key={strategy}
              type="button"
              role="menuitemradio"
              aria-checked={target === strategy}
              onClick={() => {
                setProposal('');
                setTarget(strategy);
              }}
            >
              <Icon name={collaborationIcon(strategy)} />
              {strategy === 'ULTRA' ? 'Ultra' : t('单执行者')}
            </button>
          ))}
        </div>
      )}
      {mode && !switching ? (
        <div className="task-role-summary">
          <p>
            {commander ? t('指挥者') : t('执行模型')}
            <b>{picker.label}</b>
          </p>
          {commander &&
            (['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const).map((role) => {
              const members = snapshot?.pools.find((item) => item.role === role)?.members;
              if (!members?.length) return null;
              const names = members.map((member) => chatModelLabel(catalog, member)).join(' · ');
              return (
                <p key={role}>
                  {role === 'LARGE_EXECUTOR' ? t('大模型执行者') : t('小模型执行者')}
                  <b title={names}>{names}</b>
                </p>
              );
            })}
        </div>
      ) : noExecutor ? (
        <p className="picker-hint">{t('Ultra 需要至少一个可用的大模型执行者。')}</p>
      ) : (
        <ChatModelList
          key={target}
          choices={choices}
          heading={heading}
          before={
            updated && (
              <p className="picker-hint">
                {t('模型配置已更新。重新选择「{model}」后，本会话将使用新配置。', {
                  model: chatModelLabel(catalog, updated.model),
                })}
              </p>
            )
          }
          selected={proposal || (switching ? null : selectedId)}
          disabled={unavailable}
          onSelect={(id) => {
            if (switching || (commander && id !== selectedId)) setProposal(id);
            else confirm(id);
          }}
        />
      )}
      {unavailable && !noExecutor && (!mode || switching) && (
        <p className="picker-hint">{t('当前操作结束后可切换模型')}</p>
      )}
      {chosen && !unavailable && (
        <div className="picker-confirm">
          <p className="picker-hint">
            {switching
              ? t('当前动作完成后切换，保留会话、成果和剩余额度。')
              : t('允许接续模型读取本任务历史和获准资料。')}
          </p>
          <button
            type="button"
            role="menuitem"
            className="picker-item"
            onClick={() => confirm(proposal)}
          >
            <b>
              {switching
                ? commander
                  ? t('切换为 Ultra')
                  : t('切换为{mode}', { mode: t('单执行者') })
                : t('更换指挥者')}{' '}
              · {chatModelLabel(catalog, chosen.model)}
            </b>
            <Icon name="arrow-right" />
          </button>
        </div>
      )}
    </>
  );
}
