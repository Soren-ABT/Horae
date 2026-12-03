import type { GatewayAuthority } from '../gateway-authority.js';

type Ports = { gateway: GatewayAuthority };
export const GatewayRequests = {
  'gateway.admin': (ports: Ports, input?: unknown) => ports.gateway.admin(input),
  'gateway.process': (ports: Ports, input?: unknown) => ports.gateway.process(input),
};
