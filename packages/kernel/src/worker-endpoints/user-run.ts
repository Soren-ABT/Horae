import { Engine } from '../engine.js';

export interface UserRunRequestsPorts {
  engine: Pick<Engine, 'userInboxGet'>;
}

export const UserRunRequests = {
  'control.userInbox': async (ports: UserRunRequestsPorts, payload?: unknown) =>
    ports.engine.userInboxGet(payload),
};
