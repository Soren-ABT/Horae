import {
  ListNavigationInputSchema,
  CreateNavigationProjectInputSchema,
  UpdateNavigationProjectInputSchema,
  DeleteNavigationProjectInputSchema,
  ConversationMutationInputSchema,
  SaveRunPresetInputSchema,
  GetRunPresetInputSchema,
  DeleteRunPresetInputSchema,
  UpdateNavigationPreferencesInputSchema,
} from '../../../contracts/src/navigation.js';
import { KernelClient } from '../../../kernel/src/index.js';
import type { Identity, Applied } from '../endpoint-types.js';
export interface NavigationPorts {
  client: Pick<KernelClient, 'request'>;
  changed: () => void;
}
async function handleListNavigation(ports: NavigationPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('navigation.list', ListNavigationInputSchema.parse(raw));
}
async function handleCreateNavigationProject(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = CreateNavigationProjectInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>('control.navigationProjectCreate', {
    ...identity!,
    input,
  });
  ports.changed();
  return applied.result;
}
async function handleUpdateNavigationProject(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = UpdateNavigationProjectInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>('control.navigationProjectUpdate', {
    ...identity!,
    input,
  });
  ports.changed();
  return applied.result;
}
async function handleDeleteNavigationProject(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = DeleteNavigationProjectInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>('control.navigationProjectDelete', {
    ...identity!,
    input,
  });
  ports.changed();
  return applied.result;
}
async function handleUpdateConversation(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = ConversationMutationInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>(
    'control.navigationConversationUpdate',
    { ...identity!, input },
  );
  ports.changed();
  return applied.result;
}
async function handleSaveRunPreset(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = SaveRunPresetInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>('control.navigationPresetSave', {
    ...identity!,
    legacyReadOnly: true,
    input,
  });
  ports.changed();
  return applied.result;
}
async function handleGetRunPreset(ports: NavigationPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('navigation.presetGet', GetRunPresetInputSchema.parse(raw));
}
async function handleDeleteRunPreset(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = DeleteRunPresetInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>('control.navigationPresetDelete', {
    ...identity!,
    input,
  });
  ports.changed();
  return applied.result;
}
async function handleUpdateNavigationPreferences(
  ports: NavigationPorts,
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input = UpdateNavigationPreferencesInputSchema.parse(raw);
  const applied = await ports.client.request<Applied<unknown>>(
    'control.navigationPreferencesUpdate',
    { ...identity!, input },
  );
  ports.changed();
  return applied.result;
}
export const NavigationEndpoints = {
  'desktop.listNavigation': handleListNavigation,
  'desktop.createNavigationProject': handleCreateNavigationProject,
  'desktop.updateNavigationProject': handleUpdateNavigationProject,
  'desktop.deleteNavigationProject': handleDeleteNavigationProject,
  'desktop.updateConversation': handleUpdateConversation,
  'desktop.saveRunPreset': handleSaveRunPreset,
  'desktop.getRunPreset': handleGetRunPreset,
  'desktop.deleteRunPreset': handleDeleteRunPreset,
  'desktop.updateNavigationPreferences': handleUpdateNavigationPreferences,
};
