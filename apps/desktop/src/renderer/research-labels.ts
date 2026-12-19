import { t } from './i18n.js';
import type {
  ResearchDraft,
  ResearchSource,
  UserResearchView,
} from '../../../../packages/contracts/src/research.js';
export const claimTypes: Record<ResearchDraft['claims'][number]['type'], string> = {
  LITERATURE: '文献陈述',
  HYPOTHESIS: '假设',
  DATA_OBSERVATION: '数据观察',
  DERIVATION: '推导或外推',
};
export const unknownLabels: Record<string, string> = {
  SEMANTIC_ENTAILMENT: '来源是否在语义上支持主张',
  DATA_AUTHENTICITY: '数据的真实性与采集过程',
  STUDY_DESIGN: '实验与统计设计是否有效',
  GENERALIZATION: '结论能否推广到其他条件',
  FORMAL_PROOF: '推导是否具有形式化证明',
  ROOT_GOAL_COVERAGE: '整份交付是否覆盖根目标与全部义务',
};
export const relationLabels = { SUPPORTS: '支持', CONTRADICTS: '反对', LIMITS: '限制' };
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : t('科研证据读取失败。');
export const sourceLabel = (source: ResearchSource) =>
  source.kind === 'PROJECT'
    ? source.project.path
    : t('资料 {value1}', { value1: String(source.knowledge.documentId.slice(0, 12)) });
export const refOf = (dossier: NonNullable<UserResearchView['dossier']>) => ({
  id: dossier.id,
  revision: dossier.revision,
  artifactHash: dossier.artifactHash,
});
