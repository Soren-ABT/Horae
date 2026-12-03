import { expect, it } from 'vitest';
import type { ClusterScope } from '../packages/contracts/src/cluster.js';
import type { UserSubagentView } from '../packages/contracts/src/subagent.js';
import {
  agentGroup,
  type AgentGroup,
} from '../apps/desktop/src/renderer/features/chat/side-agent-list.js';

it('keeps paused, blocked and unsettled work visible, and separates stopped work from successful results', () => {
  const states: Record<ClusterScope['state'] | UserSubagentView['state'], AgentGroup> = {
    READY: 'opened',
    RUNNING: 'opened',
    WAITING: 'opened',
    PAUSED: 'opened',
    BLOCKED: 'opened',
    UNKNOWN: 'opened',
    CANDIDATE: 'opened',
    CLOSED: 'completed',
    SUCCEEDED: 'completed',
    FAILED: 'stopped',
    CANCELLED: 'stopped',
    ORPHANED: 'stopped',
  };
  for (const state of Object.keys(states) as Array<keyof typeof states>)
    expect(agentGroup(state)).toBe(states[state]);
});
