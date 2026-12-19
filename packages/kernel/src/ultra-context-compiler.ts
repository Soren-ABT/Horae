import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { buildUserContext, type UserContextSource } from './user-context.js';

/** Commander state and worker packets have separate sources and separate capacity checks. */
export class UltraContextCompiler {
  commander(source: UserContextSource, selectedAgentMd?: UserContextSource['agentMd']) {
    return buildUserContext(source, selectedAgentMd);
  }
  worker(
    instructions: string,
    packet: unknown,
    maxBytes: number,
    fit?: (packetBytes: number) => void,
  ) {
    const prefix = instructions + '\nBEGIN_CLUSTER_PACKET\n';
    const suffix = '\nEND_CLUSTER_PACKET';
    fit?.(maxBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
    const prompt = prefix + canonicalJson(packet) + suffix;
    if (Buffer.byteLength(prompt) > maxBytes)
      throw new HoraeError(
        'CONTEXT_CAPACITY',
        'Required worker obligations, inbox and selected dependencies exceed its capacity',
      );
    return prompt;
  }
}
