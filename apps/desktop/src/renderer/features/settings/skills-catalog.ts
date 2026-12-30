import type {
  ActivateSkillInput,
  DeactivateSkillInput,
  SkillCatalogQuery,
  SkillCatalogView,
} from '../../../../../../packages/contracts/src/desktop-skills.js';
import type { SkillCard } from '../../../../../../packages/contracts/src/skills.js';
import { t } from '../../i18n.js';
import { selectionState, sameSkill } from '../../integrations/skills-catalog.js';

type ProjectSource = {
  taskId: string;
  state: string;
  authorizationVersion: number;
};

// Only describe a global-only catalog when the existing task data establishes it.
// An empty project filter by itself cannot distinguish missing access from an empty folder.
export function globalSkillsOnly(
  task:
    | { id: string; allowedCapabilities: readonly string[]; authorizationVersion: number }
    | undefined,
  access: { workspace: ProjectSource | null; projectGrant: ProjectSource | null } | null,
) {
  if (!task) return false;
  const readable = (permission: string, source: ProjectSource | null | undefined) =>
    task.allowedCapabilities.includes(permission) &&
    (!access ||
      (source?.state === 'ACTIVE' &&
        source.taskId === task.id &&
        source.authorizationVersion === task.authorizationVersion));
  return (
    !readable('workspace.read', access?.workspace) &&
    !readable('project.read', access?.projectGrant)
  );
}

// A refresh or authorization change can finish while the write is in flight.
// Only attach a reply to the exact view that the user reviewed.
export function mergeSkillSelection(
  reviewed: SkillCatalogView,
  current: SkillCatalogView | null,
  activation: NonNullable<SkillCatalogView['activation']>,
  authorizationVersion: number | undefined,
) {
  if (
    reviewed !== current ||
    (authorizationVersion !== undefined &&
      activation.authorizationVersion !== authorizationVersion) ||
    (activation.card && !reviewed.catalog.some((card) => sameSkill(card, activation.card)))
  )
    return null;
  return { ...reviewed, activation };
}

export type SkillChange =
  | { action: 'activate'; input: ActivateSkillInput }
  | { action: 'deactivate'; input: DeactivateSkillInput };

export function skillChange(
  view: SkillCatalogView,
  scope: SkillCatalogQuery | null,
  authorizationVersion: number | undefined,
  card: SkillCard | null,
): SkillChange | null {
  const prior = view.activation;
  if (!scope || (prior && prior.taskId !== scope.taskId)) return null;
  const taskId = scope.taskId;
  if (!card)
    return prior?.card
      ? { action: 'deactivate', input: { taskId, expectedRevision: prior.revision } }
      : null;
  if (!view.catalog.some((entry) => sameSkill(entry, card))) return null;
  if (
    selectionState(view, scope, authorizationVersion) === 'selected' &&
    sameSkill(card, prior?.card)
  )
    return null;
  return {
    action: 'activate',
    input: {
      taskId,
      path: scope.path,
      name: card.name,
      contentHash: card.contentHash,
      expectedRevision: prior?.revision ?? null,
    },
  };
}

export function selectionErrorKey(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'SKILL_SOURCE_CHANGED' || code === 'SKILL_ACTIVATION_CONFLICT') {
    return '技能来源或对话选择已变化。请核对最新目录后再操作。';
  }
  return '未能确认技能变更。请核对最新选择。';
}

export const selectionError = (error: unknown) => t(selectionErrorKey(error));
