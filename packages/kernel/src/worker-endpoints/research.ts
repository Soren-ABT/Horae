import { Engine } from '../engine.js';

export interface ResearchRequestsPorts {
  engine: Pick<Engine, 'userGetResearch' | 'userReadResearch' | 'userResearchSources'>;
}

export const ResearchRequests = {
  'control.userResearchGet': async (ports: ResearchRequestsPorts, payload?: unknown) =>
    ports.engine.userGetResearch(payload),
  'control.userResearchRead': async (ports: ResearchRequestsPorts, payload?: unknown) =>
    ports.engine.userReadResearch(payload),
  'control.userResearchSources': async (ports: ResearchRequestsPorts, payload?: unknown) =>
    ports.engine.userResearchSources(payload),
};
