import type {
  SkillCatalogQuery,
  SkillCatalogView,
} from '../../../../../packages/contracts/src/desktop-skills.js';
import type { SkillCard } from '../../../../../packages/contracts/src/skills.js';
import { t } from '../i18n.js';
import { skills as english } from '../locales/skills.js';
import { sameSkill } from './skills-preview.js';

export { sameSkill };

export const skillSources = {
  PROJECT: '项目技能',
  USER: '个人技能',
  PLUGIN: '插件技能',
  BUILTIN: '内置技能',
} satisfies Record<SkillCard['owner'], string>;

// Built-in metadata can end mid-word at the contract's 256-character limit.
// Keep the original searchable. Never relabel a project, plug-in or user card.
const builtinCopy: Record<string, readonly [string, string]> = {
  'software-fault-verification': [
    '复现故障与验证修复',
    '复现问题，核对修复后原来的故障是否仍会出现。',
  ],
  'research-evidence-check': ['核对研究证据', '根据原始证据核对研究结论，比较实验条件。'],
  'ieee-citation': [
    'IEEE 引用与参考文献',
    '核对正文引文、参考文献和 BibTeX 条目，检查 DOI 与期刊或会议名称。',
  ],
  'ieee-experiment': ['IEEE 实验设计', '对照论文主张检查基线、消融实验、评价指标和比较的公平性。'],
  'ieee-figure-table': ['IEEE 图表', '检查图表、图注和排版，改进结果的可读性。'],
  'ieee-latex': ['IEEE LaTeX 排版', '排查 IEEEtran 模板、编译、公式、浮动体和双栏排版问题。'],
  'ieee-paper-reader': ['IEEE 论文精读', '梳理论文的问题、方法、数据集、实验结果和局限。'],
  'ieee-polishing': ['IEEE 英文润色', '翻译或润色英文稿件，调整技术表述与段落结构。'],
  'ieee-response': ['IEEE 审稿回复', '整理审稿意见，制定修改计划并逐条起草回复。'],
  'ieee-reviewer': ['IEEE 论文评审', '从审稿人角度检查选题、创新性、技术论证、实验和表达。'],
  'ieee-summarize': ['IEEE 写作材料整理', '根据实验记录、代码、笔记和文献整理写作提纲。'],
  'ieee-writing': [
    'IEEE 论文写作',
    '起草或重组 IEEE 论文的标题、摘要、引言、相关工作和方法等部分。',
  ],
};
function builtinLabels(card: SkillCard) {
  return card.owner === 'BUILTIN' && Object.hasOwn(builtinCopy, card.name)
    ? builtinCopy[card.name]
    : undefined;
}
export function skillTitle(card: SkillCard) {
  const labels = builtinLabels(card);
  return labels ? t(labels[0]) : card.name;
}
export function skillSummary(card: SkillCard) {
  const labels = builtinLabels(card);
  return labels ? t(labels[1]) : card.description;
}
const fold = (text: string) => text.normalize('NFKC').toLowerCase();
export const indexSkill = (card: SkillCard) => {
  const labels = builtinLabels(card);
  const source = skillSources[card.owner];
  // Keep a selection discoverable through a live language change. Only names
  // from the bundled catalog are looked up in the translation dictionary.
  return {
    card,
    title: skillTitle(card),
    search: fold(
      [
        card.name,
        card.description,
        card.locator,
        card.scope,
        card.version,
        card.owner,
        source,
        english[source],
        card.contentHash,
        card.sourceHash,
        ...(labels ? [labels[0], english[labels[0]], labels[1], english[labels[1]]] : []),
      ].join(' '),
    ),
  };
};

export type SkillSource = SkillCard['owner'] | 'all';
export function matchSkills(
  index: ReturnType<typeof indexSkill>[],
  query: string,
  source: SkillSource,
) {
  const words = fold(query).trim().split(/\s+/u).filter(Boolean);
  return index.filter(
    ({ card, search }) =>
      (source === 'all' || source === card.owner) && words.every((term) => search.includes(term)),
  );
}

// A saved pin may be stale or outside the inspected path. The runtime determines
// whether a skill is used when a request is prepared with its actual read scopes.
export function selectionState(
  view: SkillCatalogView,
  scope: SkillCatalogQuery,
  authorizationVersion: number | undefined,
) {
  const selected = view.activation;
  if (!selected) return 'automatic';
  if (selected.taskId !== scope.taskId) return 'changed';
  if (!selected.card) return 'disabled';
  if (authorizationVersion !== undefined && selected.authorizationVersion !== authorizationVersion)
    return 'changed';
  if (view.catalog.some((card) => sameSkill(card, selected.card))) return 'selected';
  return selected.requestedPath !== scope.path ? 'outside' : 'changed';
}
