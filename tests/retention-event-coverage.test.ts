import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eventRetentionPolicy } from '../packages/kernel/src/artifact-retention-policy.js';
import { retentionWriterInventory } from '../scripts/retention-writer-inventory.mjs';

interface WriterRow {
  file: string;
  line: number;
  method: string;
  values: string[];
  expression: string;
  payload?: string;
}
describe('retention writer event recognition inventory', () => {
  it('assigns an explicit policy owner to every audited producer event type', () => {
    const inventory = retentionWriterInventory() as {
      events: string[];
      rows: WriterRow[];
      unresolvedEvents: Array<WriterRow & { forwardedParameter: boolean }>;
    };
    const missing: Array<{ type: string; writers: WriterRow[] }> = [];
    for (const type of inventory.events) {
      try {
        const value = eventRetentionPolicy(type, {});
        if (value.blockers.includes(`UNSUPPORTED_EVENT_TYPE:${type}`))
          missing.push({
            type,
            writers: inventory.rows.filter((row) => row.values.includes(type)),
          });
      } catch {
        // {} failing an owning schema proves recognition only, never reference completeness.
      }
    }
    const reportPath = process.env.HORAE_RETENTION_COVERAGE_REPORT;
    if (reportPath)
      writeFileSync(
        reportPath,
        JSON.stringify(
          {
            purpose:
              'Recognition coverage only; strict-shape rejection is not a complete graph certificate',
            eventTypes: inventory.events.length,
            recognized: inventory.events.length - missing.length,
            missing,
          },
          null,
          2,
        ) + '\n',
      );
    expect(missing.map((item) => item.type)).toEqual([]);
    expect(inventory.unresolvedEvents.filter((row) => !row.forwardedParameter)).toEqual([]);
    expect(eventRetentionPolicy('FutureEventV99', {}).blockers).toContain(
      'UNSUPPORTED_EVENT_TYPE:FutureEventV99',
    );
  }, 120_000);
});
