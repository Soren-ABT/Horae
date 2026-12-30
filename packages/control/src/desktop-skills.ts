import { HoraeError } from '../../contracts/src/canonical-json.js';
import {
  SkillCatalogViewSchema,
  type SkillCatalogQuery,
  type ActivateSkillInput,
  type DeactivateSkillInput,
} from '../../contracts/src/desktop-skills.js';
import { ActiveSkillRecordSchema } from '../../contracts/src/skills.js';

export function checkedSkillCatalog(input: SkillCatalogQuery, reply: unknown) {
  const view = SkillCatalogViewSchema.parse(reply);
  if (view.activation && view.activation.taskId !== input.taskId) {
    throw new HoraeError('SKILL_ACTIVATION_CONFLICT', 'The selected conversation changed');
  }
  return view;
}

export function checkedSkillChange(
  input: ActivateSkillInput | DeactivateSkillInput,
  reply: unknown,
) {
  const result = ActiveSkillRecordSchema.parse(reply);
  const matches =
    'name' in input
      ? result.card?.name === input.name &&
        result.card.contentHash === input.contentHash &&
        result.requestedPath === input.path
      : result.card === null && result.requestedPath === null;
  if (
    !matches ||
    result.taskId !== input.taskId ||
    result.revision !== (input.expectedRevision ?? 0) + 1
  ) {
    throw new HoraeError(
      'SKILL_ACTIVATION_CONFLICT',
      'The skill selection changed. Reload before trying again.',
    );
  }
  return result;
}
