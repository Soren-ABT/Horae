import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import type { ResearchSourceChoice } from '../packages/contracts/src/research-source-query.js';
import { ResearchSourceQueryAuthority } from '../packages/kernel/src/research-source-query.js';

const task = { id: 'root' } as Task;
const choice = (id: string): ResearchSourceChoice => ({
  source: {
    id,
    kind: 'PROJECT',
    toolRequestId: `tool-${id}`,
    toolReceiptArtifactHash: '1'.repeat(64),
    toolResultArtifactHash: '2'.repeat(64),
    artifactHash: '3'.repeat(64),
    offsetBytes: 0,
    bytesLength: 1,
    project: { snapshotId: 'snapshot', manifestHash: '4'.repeat(64), path: `${id}.json` },
  },
  label: `${id}.json`,
  readSpan: { startBytes: 0, endBytes: 1, totalBytes: 1, wholeFile: true },
});
describe('bounded registered research source discovery', () => {
  it('does not report no results or an exact total before all scans, and filters later batches', () => {
    const scan = vi.fn((_task: Task, offset: number) =>
      offset === 0
        ? { items: [choice('other')], nextOffset: 32, complete: false, scannedBytes: 100 }
        : { items: [choice('needle')], nextOffset: null, complete: true, scannedBytes: 200 },
    );
    const authority = new ResearchSourceQueryAuthority(
      () => ({ task, identity: { generation: 1 } }),
      scan,
    );
    const first = authority.query({ taskId: 'root', query: 'needle' });
    expect(first).toMatchObject({ items: [], total: null, complete: false, scannedBytes: 100 });
    const second = authority.query({ taskId: 'root', query: 'needle', cursor: first.nextCursor });
    expect(second).toMatchObject({ total: 1, complete: true, nextCursor: null, scannedBytes: 200 });
    expect(second.items[0]?.source.id).toBe('needle');
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it('paginates whole choices, deduplicates and replays lost-ACK cursors without another scan', () => {
    const scan = vi.fn(() => ({
      items: [choice('a'), choice('a'), choice('b'), choice('c')],
      nextOffset: null,
      complete: true,
      scannedBytes: 123,
    }));
    const authority = new ResearchSourceQueryAuthority(() => ({ task, identity: 'catalog' }), scan);
    const first = authority.query({ taskId: 'root', limit: 1 });
    expect(first.items.map((item) => item.source.id)).toEqual(['a']);
    expect(first.total).toBe(3);
    const second = authority.query({ taskId: 'root', limit: 1, cursor: first.nextCursor });
    const third = authority.query({ taskId: 'root', limit: 1, cursor: second.nextCursor });
    expect(third.items[0]?.source.id).toBe('c');
    expect(third.complete).toBe(true);
    expect(authority.query({ taskId: 'root', limit: 1, cursor: first.nextCursor })).toEqual(second);
    expect(scan).toHaveBeenCalledTimes(1);
  });
  it('invalidates saved metadata pages when task authority or catalog changes', () => {
    let identity = 'authorized';
    const authority = new ResearchSourceQueryAuthority(
      () => ({ task, identity }),
      () => ({
        items: [choice('a'), choice('b')],
        nextOffset: null,
        complete: true,
        scannedBytes: 10,
      }),
    );
    const first = authority.query({ taskId: 'root', limit: 1 });
    identity = 'revoked';
    expect(() => authority.query({ taskId: 'root', limit: 1, cursor: first.nextCursor })).toThrow(
      /authority changed/,
    );
    expect(() => authority.query({ taskId: 'other', limit: 1, cursor: first.nextCursor })).toThrow(
      /authority changed/,
    );
  });
  it('rejects expired cursors, changing query and scans that cannot advance', () => {
    const authority = new ResearchSourceQueryAuthority(
      () => ({ task, identity: 'catalog' }),
      () => ({ items: [], nextOffset: 1, complete: false, scannedBytes: 0 }),
    );
    const first = authority.query({ taskId: 'root' });
    expect(() =>
      authority.query({ taskId: 'root', query: 'changed', cursor: first.nextCursor }),
    ).toThrow(/authority changed/);
    const restarted = new ResearchSourceQueryAuthority(
      () => ({ task, identity: 'catalog' }),
      vi.fn(),
    );
    expect(() => restarted.query({ taskId: 'root', cursor: first.nextCursor })).toThrow(
      /restart or expiry/,
    );
    expect(() => authority.query({ taskId: 'root', cursor: first.nextCursor })).toThrow(
      /forward progress/,
    );
  });
});
