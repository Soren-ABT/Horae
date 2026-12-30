import type { SkillCatalogView } from '../../../../../../packages/contracts/src/desktop-skills.js';
import { locale, t } from '../../i18n.js';
import {
  indexSkill,
  matchSkills,
  selectionState,
  skillSources,
  skillSummary,
} from '../../integrations/skills-catalog.js';
import {
  sameSkill,
  skillPreviewIntent,
  type SkillPreviewIntent,
} from '../../integrations/skills-preview.js';
import type { EditorOption } from './reference-options.js';

export type SkillDirectory = {
  filter: (query: string, preview: (intent: SkillPreviewIntent) => void) => EditorOption[];
};

export function skillDirectory(
  taskId: string | null,
  authorization: number | null,
  view: SkillCatalogView,
): SkillDirectory {
  let language = locale();
  let entries = view.catalog.map(indexSkill);
  const selected =
    taskId &&
    selectionState(view, { taskId, path: null }, authorization ?? undefined) === 'selected'
      ? view.activation?.card
      : null;
  return {
    filter(query, preview) {
      if (language !== locale()) {
        language = locale();
        entries = view.catalog.map(indexSkill);
      }
      const key = query.normalize('NFKC').toLowerCase();
      const matches = matchSkills(entries, key, 'all');
      // A direct name wins over a mention in another card's description.
      const rank = (item: (typeof entries)[number]) =>
        item.card.name === key || item.title.toLowerCase() === key
          ? 0
          : item.card.name.startsWith(key) || item.title.toLowerCase().startsWith(key)
            ? 1
            : 2;
      if (key) matches.sort((a, b) => rank(a) - rank(b));
      return matches.slice(0, 8).map(({ card, title }) => {
        const intent = skillPreviewIntent(taskId, authorization, view, card);
        const active = sameSkill(card, selected);
        const duplicate = entries.some((row) => row.card !== card && row.card.name === card.name);
        const description = duplicate
          ? (card.scope ?? card.locator) + ' · ' + card.contentHash.slice(0, 8)
          : title === card.name
            ? skillSummary(card)
            : card.name + ' · ' + skillSummary(card);
        return {
          command: JSON.stringify(intent),
          label: title,
          icon: active ? 'check' : 'book-open',
          badge: t(skillSources[card.owner]),
          description: (active ? t('已选择') + ' · ' : '') + description,
          action: () => preview(intent),
        };
      });
    },
  };
}

export async function readSkillDirectory(taskId: string | null, authorization: number | null) {
  const view = taskId
    ? await window.horae.skillCatalog({ taskId, path: null })
    : { catalog: await window.horae.skillProfile(), activation: null };
  return skillDirectory(taskId, authorization, view);
}
