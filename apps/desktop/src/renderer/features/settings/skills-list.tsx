import { useMemo, useState } from 'react';
import type { SkillCard } from '../../../../../../packages/contracts/src/skills.js';
import { locale, t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { Button, IconButton } from '../../design/primitives.js';
import { IntegrationSearch } from './integration-search.js';
import {
  indexSkill,
  matchSkills,
  sameSkill,
  skillSources,
  type SkillSource,
} from '../../integrations/skills-catalog.js';

interface Props {
  catalog: SkillCard[];
  selected: SkillCard | null;
  profile: boolean;
  inspectOnly: boolean;
  inspect: (card: SkillCard) => void;
  reload: () => void;
}

const countPerPage = 24;

function SkillGuide() {
  return (
    <details className="skills-guide">
      <summary>
        <Icon name="chevron" size={15} />
        {t('如何添加技能')}
      </summary>
      <p>{t('在 SKILL.md 文件开头填写名称和说明，再写下技能步骤。')}</p>
      <pre dir="ltr">
        <code>{'---\nname: proof\ndescription: ' + t('核对文稿中的引文') + '\n---'}</code>
      </pre>
      <p>
        <b>{t('项目技能')}</b>
        {t('将文件放入项目，例如下方路径。对话需要有权读取包含该文件的项目快照。')}
      </p>
      <code dir="ltr">skills/proof/SKILL.md</code>
      <p>
        <b>{t('个人技能')}</b>
        {t(
          '先确认 Horae CLI 已连接此用户资料。以下子命令会提交当前目录中的文件内容，审核通过后刷新此页。',
        )}
      </p>
      <code dir="ltr">skills propose ./SKILL.md</code>
    </details>
  );
}

export function SkillsList({ catalog, selected, profile, inspectOnly, inspect, reload }: Props) {
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<SkillSource>('all');
  const [limit, setLimit] = useState(countPerPage);
  const language = locale();
  const index = useMemo(() => catalog.map(indexSkill), [catalog, language]);
  const matches = useMemo(() => matchSkills(index, query, source), [index, query, source]);
  const sources = (Object.keys(skillSources) as SkillCard['owner'][]).filter((owner) =>
    catalog.some((card) => card.owner === owner),
  );
  const reset = () => {
    setQuery('');
    setSource('all');
    setLimit(countPerPage);
  };
  const refresh = (
    <IconButton label={t('刷新技能目录')} onClick={reload}>
      <Icon name="refresh" size={16} />
    </IconButton>
  );
  if (!catalog.length)
    return (
      <div className="skills-empty">
        <div>
          <strong>{profile ? t('暂无个人技能') : t('此范围内没有可用技能')}</strong>
          <p>
            {profile
              ? t('通过 Horae CLI 提交并审核通过的个人技能会显示在这里。')
              : t('请核对项目路径与对话的访问范围。')}
          </p>
          <SkillGuide />
        </div>
        {refresh}
      </div>
    );
  return (
    <>
      <div className="skills-filter">
        <IntegrationSearch
          results
          label={t('搜索技能、说明或来源')}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setLimit(countPerPage);
          }}
        />
        {sources.length > 1 && (
          <select
            aria-label={t('筛选技能来源')}
            value={source}
            onChange={(event) => {
              setSource(event.currentTarget.value as SkillSource);
              setLimit(countPerPage);
            }}
          >
            <option value="all">{t('全部来源')}</option>
            {sources.map((owner) => (
              <option key={owner} value={owner}>
                {t(skillSources[owner])}
              </option>
            ))}
          </select>
        )}
        {refresh}
      </div>
      {matches.length ? (
        <ul className="skills-list" aria-label={t('技能目录')}>
          {matches.slice(0, limit).map(({ card, title }) => {
            const active = sameSkill(card, selected);
            return (
              <li key={card.name}>
                <button
                  className="skill-entry"
                  data-catalog-result
                  onClick={() => inspect(card)}
                  aria-current={active ? 'true' : undefined}
                >
                  <span className="skill-copy">
                    <strong dir="auto">{title}</strong>
                    {title === card.name ? (
                      <span className="skill-description" dir="auto">
                        {card.description}
                      </span>
                    ) : (
                      <code dir="auto">{card.name}</code>
                    )}
                  </span>
                  <span className="skill-meta">
                    <span>{t(skillSources[card.owner])}</span>
                    {card.version !== card.contentHash.slice(0, 12) && (
                      <code dir="auto">{card.version}</code>
                    )}
                  </span>
                  <span className="skill-action">
                    {active ? t('已选择') : inspectOnly ? t('查看') : t('选择')}
                    <Icon name="chevron" size={15} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="skills-empty">
          <p role="status">{t('没有匹配的技能。')}</p>
          <Button onClick={reset}>{t('清除筛选')}</Button>
        </div>
      )}
      {matches.length > limit && (
        <Button className="skills-more" onClick={() => setLimit(limit + countPerPage)}>
          {t('显示更多技能（还剩 {count} 项）', { count: matches.length - limit })}
        </Button>
      )}
    </>
  );
}
