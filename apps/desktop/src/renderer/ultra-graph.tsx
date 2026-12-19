import { t } from './i18n.js';
import { useId } from 'react';
import type { ClusterScope } from '../../../../packages/contracts/src/cluster.js';
import { Icon } from './icons.js';
import './ultra-graph.css';

export function scopeStatusLabel(scope: ClusterScope): string {
  if (scope.state === 'CANDIDATE' && scope.resolution)
    return { INCLUDE: t('已纳入汇合'), REJECT: t('不采纳'), DEFER: t('保留争议') }[
      scope.resolution.disposition
    ];
  return {
    READY: t('待推进'),
    RUNNING: t('执行中'),
    WAITING: t('等待依赖'),
    PAUSED: t('已暂停'),
    CANDIDATE: t('待汇合'),
    FAILED: t('失败'),
    CANCELLED: t('已取消'),
    CLOSED: t('已收束'),
    BLOCKED: t('阻塞'),
  }[scope.state];
}

export function layoutUltraScopes(scopes: readonly ClusterScope[]) {
  const known = new Map(scopes.map((scope) => [scope.id, scope]));
  const levels = new Map<string, number>();
  const visit = (id: string, pending: Set<string>): number => {
    if (levels.has(id)) return levels.get(id)!;
    if (pending.has(id)) return 0;
    const scope = known.get(id);
    if (!scope) return -1;
    const next = new Set(pending).add(id);
    const level = Math.max(
      0,
      ...scope.dependencies.filter((dep) => known.has(dep)).map((dep) => visit(dep, next) + 1),
    );
    levels.set(id, level);
    return level;
  };
  const rows = new Map<number, number>();
  return scopes.map((scope) => {
    const level = visit(scope.id, new Set());
    const row = rows.get(level) ?? 0;
    rows.set(level, row + 1);
    return { scope, x: level * 228 + 14, y: row * 108 + 14 };
  });
}

export function UltraGraph({
  scopes,
  selected,
  onSelect,
}: {
  scopes: readonly ClusterScope[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const marker = useId().replaceAll(':', '');
  const nodes = layoutUltraScopes(scopes);
  const width = Math.max(224, ...nodes.map((node) => node.x + 214));
  const height = Math.max(120, ...nodes.map((node) => node.y + 94));
  if (!nodes.length)
    return (
      <div className="ultra-graph-empty">
        <Icon name="cluster" size={28} />
        <span>{t('等待派发')}</span>
      </div>
    );
  return (
    <div className="ultra-graph-scroll" role="group" aria-label={t('Ultra 工作依赖图')}>
      <div className="ultra-graph-board" style={{ width, height }}>
        <svg className="ultra-graph-edges" width={width} height={height} aria-hidden="true">
          <defs>
            <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
              <path d="M0 0 6 3 0 6" fill="currentColor" />
            </marker>
          </defs>
          {nodes.flatMap((node) =>
            node.scope.dependencies.map((dependency) => {
              const from = nodes.find((candidate) => candidate.scope.id === dependency);
              if (!from) return null;
              const start = from.x + 200;
              const end = node.x - 4;
              return (
                <path
                  key={`${dependency}:${node.scope.id}`}
                  d={`M${start},${from.y + 40} C${start + 14},${from.y + 40} ${end - 14},${node.y + 40} ${end},${node.y + 40}`}
                  markerEnd={`url(#${marker})`}
                />
              );
            }),
          )}
        </svg>
        {nodes.map(({ scope, x, y }) => (
          <button
            key={scope.id}
            type="button"
            className="ultra-work-node"
            style={{ left: x, top: y }}
            data-state={scope.state}
            aria-pressed={selected === scope.id}
            title={`${scope.packet.goal}\n${scope.slot.modelBinding.model} · ${scopeStatusLabel(scope)}`}
            aria-label={`${scope.packet.goal} · ${scopeStatusLabel(scope)}`}
            onClick={() => onSelect(scope.id)}
          >
            <span className="ultra-node-heading">
              <i aria-hidden="true" />
              <strong>{scope.packet.goal}</strong>
            </span>
            <span className="ultra-node-model">{scope.slot.modelBinding.model}</span>
            <span className="ultra-node-status">{scopeStatusLabel(scope)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
