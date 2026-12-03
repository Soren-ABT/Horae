import { NavigationAuthority } from '../navigation-state.js';
import { HoraeError, canonicalJson } from '../../../contracts/src/index.js';
import type { Store } from '../../../storage/src/index.js';
import { controlIdentity } from '../worker-control-receipts.js';
import type { WorkerMessage } from '../worker-endpoint-types.js';

export interface NavigationRequestsPorts {
  store: Store;
  owner: { id: string; epoch: number };
  navigation: Pick<
    NavigationAuthority,
    | 'list'
    | 'query'
    | 'presetGet'
    | 'projectCreate'
    | 'projectUpdate'
    | 'projectDelete'
    | 'conversationUpdate'
    | 'presetSave'
    | 'presetDelete'
    | 'preferencesUpdate'
  >;
  controlReceipt: (raw: unknown) => { found: false } | { found: true; result: unknown };
}

type ControlNavigationProjectCreateKind =
  | 'control.navigationProjectCreate'
  | 'control.navigationProjectUpdate'
  | 'control.navigationProjectDelete'
  | 'control.navigationConversationUpdate'
  | 'control.navigationPresetSave'
  | 'control.navigationPresetDelete'
  | 'control.navigationPreferencesUpdate';
async function handleNavigationProjectCreate(
  ports: NavigationRequestsPorts,
  message: WorkerMessage<ControlNavigationProjectCreateKind>,
): Promise<unknown> {
  let result: unknown;
  canonicalJson(message.payload);
  const input = message.payload as {
    id: string;
    hash: string;
    input: unknown;
    legacyReadOnly?: boolean;
  };
  result = ports.store.transaction(() => {
    ports.store.assertOwner(ports.owner.id, ports.owner.epoch, Date.now());
    const previous = ports.controlReceipt(input);
    if (previous.found) return { result: previous.result, applied: false };
    let value;
    switch (message.kind) {
      case 'control.navigationProjectCreate':
        value = ports.navigation.projectCreate(input.input);
        break;
      case 'control.navigationProjectUpdate':
        value = ports.navigation.projectUpdate(input.input);
        break;
      case 'control.navigationProjectDelete':
        value = ports.navigation.projectDelete(input.input);
        break;
      case 'control.navigationConversationUpdate':
        value = ports.navigation.conversationUpdate(input.input);
        break;
      case 'control.navigationPresetSave':
        if (input.legacyReadOnly)
          throw new HoraeError(
            'LEGACY_TASK_WRITE_RETIRED',
            'Create tasks with frozen model resources. Historical presets remain readable.',
          );
        value = ports.navigation.presetSave(input.input);
        break;
      case 'control.navigationPresetDelete':
        value = ports.navigation.presetDelete(input.input);
        break;
      case 'control.navigationPreferencesUpdate':
        value = ports.navigation.preferencesUpdate(input.input);
        break;
    }
    const identity = controlIdentity(input);
    ports.store.putReceipt(identity.id, identity.hash, value);
    return { result: value, applied: true };
  });
  return result;
}
export const NavigationRequests = {
  'navigation.list': async (ports: NavigationRequestsPorts, payload?: unknown) =>
    ports.navigation.list(payload),
  'control.navigationQuery': async (ports: NavigationRequestsPorts, payload?: unknown) =>
    ports.navigation.query(payload),
  'navigation.presetGet': async (ports: NavigationRequestsPorts, payload?: unknown) =>
    ports.navigation.presetGet(payload),
  'control.navigationProjectCreate': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationProjectCreate', payload }),
  'control.navigationProjectUpdate': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationProjectUpdate', payload }),
  'control.navigationProjectDelete': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationProjectDelete', payload }),
  'control.navigationConversationUpdate': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationConversationUpdate', payload }),
  'control.navigationPresetSave': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationPresetSave', payload }),
  'control.navigationPresetDelete': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationPresetDelete', payload }),
  'control.navigationPreferencesUpdate': (ports: NavigationRequestsPorts, payload?: unknown) =>
    handleNavigationProjectCreate(ports, { kind: 'control.navigationPreferencesUpdate', payload }),
};
