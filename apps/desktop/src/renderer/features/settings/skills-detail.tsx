import type { SkillCard } from '../../../../../../packages/contracts/src/skills.js';
import { t } from '../../i18n.js';
import { Button, Dialog } from '../../design/primitives.js';
import { skillSources, skillSummary, skillTitle } from '../../integrations/skills-catalog.js';
import type { SkillChange } from './skills-catalog.js';

export interface SkillDetail {
  key: string;
  card: SkillCard;
  prior: SkillCard | null;
  change: SkillChange | null;
}

function SkillDigest({ value }: { value: string }) {
  return (
    <code>
      {value.slice(0, 32)}
      <wbr />
      {value.slice(32)}
    </code>
  );
}

function PreviousSource({ prior, card }: { prior: SkillCard; card: SkillCard }) {
  if (prior.name !== card.name) return null;
  const sameContent = prior.contentHash === card.contentHash;
  const digest = sameContent ? prior.sourceHash : prior.contentHash;
  const label = sameContent ? t('来源哈希') : t('内容哈希');
  return (
    <p className="skill-prior">
      {t('原技能位置')} <code dir="auto">{prior.locator}</code>
      {' · '}
      <code title={label + ' · ' + digest}>{digest.slice(0, 12)}</code>
    </p>
  );
}

function SkillIdentity({ card }: { card: SkillCard }) {
  return (
    <dl className="skill-identity">
      <dt>{t('技能名称')}</dt>
      <dd>
        <code dir="auto">{card.name}</code>
      </dd>
      <dt>{t('技能来源')}</dt>
      <dd>
        {t(skillSources[card.owner])} · <code dir="auto">{card.locator}</code>
      </dd>
      <dt>{t('技能版本')}</dt>
      <dd>
        <code dir="auto">{card.version}</code>
      </dd>
      {card.scope && (
        <>
          <dt>{t('适用目录')}</dt>
          <dd>
            <code dir="auto">{card.scope}</code>
          </dd>
        </>
      )}
      <dt>{t('内容哈希')}</dt>
      <dd>
        <SkillDigest value={card.contentHash} />
      </dd>
      {card.sourceHash !== card.contentHash && (
        <>
          <dt>{t('来源哈希')}</dt>
          <dd>
            <SkillDigest value={card.sourceHash} />
          </dd>
        </>
      )}
    </dl>
  );
}

type Props = {
  detail: SkillDetail;
  chatTitle: string;
  closed: boolean;
  stale: boolean;
  busy: boolean;
  close: () => void;
  commit: (change: SkillChange) => Promise<void>;
};

export function SkillDialog({ detail, chatTitle, closed, stale, busy, close, commit }: Props) {
  const { card, prior, change } = detail;
  const disable = change?.action === 'deactivate';
  const action = disable ? t('确认停用技能') : prior ? t('替换技能') : t('激活技能');
  const confirm = async () => {
    if (busy || closed || stale || !change) return;
    await commit(change);
    close();
  };
  return (
    <Dialog
      open
      className="skill-layer"
      title={disable ? t('停用 {name}？', { name: skillTitle(card) }) : skillTitle(card)}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <Button data-initial-focus disabled={busy} onClick={close}>
            {change ? t('取消') : t('关闭')}
          </Button>
          {change && (
            <Button
              variant={disable ? 'danger' : 'primary'}
              disabled={closed || stale}
              busy={busy}
              onClick={() => void confirm()}
            >
              {action}
            </Button>
          )}
        </>
      }
    >
      <div className="skill-detail">
        {change && (
          <div className="skill-impact">
            <strong dir="auto">{chatTitle}</strong>
            {closed ? (
              <p role="alert">{t('对话已结束，技能仅供查看。')}</p>
            ) : stale ? (
              <p role="alert">{t('技能来源或对话选择已变化。请核对最新目录后再操作。')}</p>
            ) : disable ? (
              <p>{t('此对话将停止使用已选技能，也不再自动匹配。之后可重新选择。')}</p>
            ) : (
              <>
                {prior && (
                  <p>
                    {t('将替换 {name}（{source}，版本 {version}）。', {
                      name: prior.name,
                      source: t(skillSources[prior.owner]),
                      version: prior.version,
                    })}
                  </p>
                )}
                {prior && <PreviousSource prior={prior} card={card} />}
                <p>{t('从后续请求开始，仅在此对话的适用范围内使用。工具权限保持不变。')}</p>
              </>
            )}
          </div>
        )}
        <p dir="auto">{skillSummary(card)}</p>
        <SkillIdentity card={card} />
      </div>
    </Dialog>
  );
}
