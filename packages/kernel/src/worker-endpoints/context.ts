import { Engine } from '../engine.js';

export interface ContextRequestsPorts {
  engine: Pick<Engine, 'contextNext' | 'contextRendered' | 'contextObserve' | 'contextFail'>;
}

export const ContextRequests = {
  'context.next': async (ports: ContextRequestsPorts, payload?: unknown) =>
    ports.engine.contextNext(payload),
  'context.rendered': async (ports: ContextRequestsPorts, payload?: unknown) =>
    ports.engine.contextRendered(payload),
  'context.observe': async (ports: ContextRequestsPorts, payload?: unknown) =>
    ports.engine.contextObserve(payload),
  'context.fail': async (ports: ContextRequestsPorts, payload?: unknown) =>
    ports.engine.contextFail(payload),
};
