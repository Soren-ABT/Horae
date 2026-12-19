import { buildUserContext, type UserContextSource } from './user-context.js';

/** Continuous executor context keeps root obligations, public history and current work together. */
export class SingleContextCompiler {
  compile(source: UserContextSource, selectedAgentMd?: UserContextSource['agentMd']) {
    if (source.cluster) throw new Error('SINGLE_CONTEXT_CANNOT_OWN_TEAM_GRAPH');
    return buildUserContext(source, selectedAgentMd);
  }
}
