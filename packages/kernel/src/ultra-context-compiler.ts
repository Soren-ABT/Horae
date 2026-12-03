import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { buildUserContext, type UserContextSource } from './user-context.js';

/** Commander state and worker packets have separate sources and separate capacity checks. */
export class UltraContextCompiler {
  commander(source: UserContextSource) {
    return buildUserContext(source);
  }
  worker(instructions: string, packet: unknown, inputCeiling: number) {
    const prompt =
      instructions + '\nBEGIN_CLUSTER_PACKET\n' + canonicalJson(packet) + '\nEND_CLUSTER_PACKET';
    if (Buffer.byteLength(prompt) > Math.min(256 * 1024, inputCeiling))
      throw new HoraeError(
        'CONTEXT_CAPACITY',
        'Required worker obligations, inbox and selected dependencies exceed its capacity',
      );
    return prompt;
  }
}
