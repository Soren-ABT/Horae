import { Engine } from '../engine.js';

export interface SubagentsRequestsPorts {
  engine: Pick<
    Engine,
    'userFork' | 'userSubagents' | 'userSubagent' | 'userSubagentCurrent' | 'userSubagentSettle'
  >;
}

export const SubagentsRequests = {
  'user.fork': async (ports: SubagentsRequestsPorts, payload?: unknown) =>
    ports.engine.userFork(payload),
  'subagent.list': async (ports: SubagentsRequestsPorts, payload?: unknown) =>
    ports.engine.userSubagents(payload),
  'subagent.get': async (ports: SubagentsRequestsPorts, payload?: unknown) =>
    ports.engine.userSubagent(payload),
  'subagent.current': async (ports: SubagentsRequestsPorts, payload?: unknown) =>
    ports.engine.userSubagentCurrent(payload),
  'subagent.settle': async (ports: SubagentsRequestsPorts, payload?: unknown) =>
    ports.engine.userSubagentSettle(payload),
};
