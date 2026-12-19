import { estimateModelInput } from '../packages/providers/src/input-meter.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { it, expect } from 'vitest';
import { branchFixture, proposal } from './helpers/backend-branches.js';
it('preserves room for follow-up requests after a long native progress reply', () => {
  const f = branchFixture(1000, true);
  try {
    f.start();
    // The text fits once. Native message transport escapes the quotes again.
    const progress = proposal('progress', 'source evidence ' + '"'.repeat(29500));
    progress.frontier.summary = 'Continue reading.';
    f.settle(f.issue(), progress);
    for (let i = 0; i < 3; i++) {
      const issued = f.issue();
      const request = issued.execution!.request;
      const meter = estimateModelInput(request);
      expect(meter.inputTokens + meter.outputReserve).toBeLessThanOrEqual(
        f.input.priceProfile.inputTokenCeiling,
      );
      const packet = nativeCurrentPacket(request.native!)!.packet;
      expect(packet.historyDigest).toBeDefined();
      expect(JSON.stringify(packet)).not.toContain('\\\"'.repeat(500));
      f.settle(issued, proposal('progress', 'continue'));
    }
  } finally {
    f.artifacts.close();
    f.close();
  }
});
