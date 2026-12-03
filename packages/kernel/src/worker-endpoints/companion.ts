import type { CompanionAuthority } from '../companion-state.js';

type Ports = { companion: CompanionAuthority };
export const CompanionRequests = {
  'companion.admin': (ports: Ports, raw?: unknown) => ports.companion.admin(raw),
  'companion.device': (ports: Ports, raw?: unknown) => ports.companion.device(raw),
};
