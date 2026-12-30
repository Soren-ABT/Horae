import type { SkillCatalogView } from '../../../../../packages/contracts/src/desktop-skills.js';
import type { SkillCard } from '../../../../../packages/contracts/src/skills.js';

type SkillIdentity = Pick<
  SkillCard,
  'owner' | 'name' | 'version' | 'locator' | 'scope' | 'sourceHash' | 'contentHash'
>;

// Ephemeral navigation data. Never carry an action or display a description from
// the originating menu. The destination resolves identity against its own read.
export type SkillPreviewIntent = Readonly<{
  taskId: string | null;
  path: string | null;
  authorizationVersion: number | null;
  activationRevision: number | null;
  card: Readonly<SkillIdentity>;
}>;

export function skillPreviewIntent(
  taskId: string | null,
  authorizationVersion: number | null,
  view: SkillCatalogView,
  card: SkillCard,
  path: string | null = null,
): SkillPreviewIntent {
  const { owner, name, version, locator, scope, sourceHash, contentHash } = card;
  return {
    taskId,
    path,
    authorizationVersion,
    activationRevision: view.activation?.revision ?? null,
    card: { owner, name, version, locator, scope, sourceHash, contentHash },
  };
}

export function sameSkill(card: SkillIdentity, other: SkillIdentity | null | undefined) {
  return (
    !!other &&
    card.owner === other.owner &&
    card.name === other.name &&
    card.version === other.version &&
    card.locator === other.locator &&
    card.contentHash === other.contentHash &&
    card.sourceHash === other.sourceHash &&
    card.scope === other.scope
  );
}
