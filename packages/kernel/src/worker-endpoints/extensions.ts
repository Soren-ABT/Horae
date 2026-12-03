import type { ExtensionAuthority } from '../extensions.js';
import type { SkillAuthority } from '../skills.js';
import type { ExperienceReview } from '../experience-review.js';
import type { LifecycleHooks } from '../lifecycle-hooks.js';
import type { extensionTools } from '../extension-tools.js';
import type { extensionProvider } from '../extension-providers.js';

type Ports = {
  extensions: ExtensionAuthority;
  skills: SkillAuthority;
  experienceReview: ExperienceReview;
  hooks: LifecycleHooks;
  tools: (raw: unknown) => ReturnType<typeof extensionTools>;
  provider: (raw: unknown) => ReturnType<typeof extensionProvider>;
  stageVideo: (raw: unknown) => unknown;
};

export const ExtensionRequests = {
  'extensions.manage': (ports: Ports, raw?: unknown) => ports.extensions.manage(raw),
  'skills.manage': (ports: Ports, raw?: unknown) => ports.skills.manage(raw),
  'reviews.readExperience': (ports: Ports, raw?: unknown) => ports.experienceReview.read(raw),
  'extensions.claimHooks': (ports: Ports, raw?: unknown) => ports.hooks.claim(raw),
  'extensions.settleHook': (ports: Ports, raw?: unknown) => ports.hooks.settle(raw),
  'extensions.tools': (ports: Ports, raw?: unknown) => ports.tools(raw),
  'extensions.provider': (ports: Ports, raw?: unknown) => ports.provider(raw),
  'video.stage': (ports: Ports, raw?: unknown) => ports.stageVideo(raw),
};
