import type {
  SkillCatalogQuery,
  SkillCatalogView,
} from '../../../../../../packages/contracts/src/desktop-skills.js';
import { sameSkill, type SkillPreviewIntent } from '../../integrations/skills-preview.js';

export function resolveSkillPreview(
  intent: SkillPreviewIntent,
  view: SkillCatalogView,
  scope: SkillCatalogQuery | null,
  authorizationVersion: number | undefined,
) {
  if (
    intent.taskId !== (scope?.taskId ?? null) ||
    intent.path !== (scope?.path ?? null) ||
    intent.authorizationVersion !== (scope ? authorizationVersion : null) ||
    intent.activationRevision !== (view.activation?.revision ?? null) ||
    (view.activation && view.activation.taskId !== scope?.taskId) ||
    (!scope && intent.card.owner !== 'USER')
  )
    return null;
  // Activation addresses a name within a single scope. An ambiguous response
  // would not establish which record the kernel would choose.
  const candidates = view.catalog.filter((card) => card.name === intent.card.name);
  const candidate = candidates[0];
  return candidates.length === 1 && candidate && sameSkill(candidate, intent.card)
    ? candidate
    : null;
}
