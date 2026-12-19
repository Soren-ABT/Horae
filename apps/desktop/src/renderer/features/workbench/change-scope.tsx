import { t } from '../../i18n.js';
import { useEffect, useRef, useState } from 'react';
import type {
  ChangeSetView,
  ListChangeSetsView,
} from '../../../../../../packages/contracts/src/review.js';
import { Icon } from '../../icons.js';

export function useChangeHistory(page: ListChangeSetsView, latest: ChangeSetView) {
  const [selected, setSelected] = useState<ChangeSetView | null>(null);
  const [older, setOlder] = useState<ChangeSetView[]>([]);
  const [lastPage, setLastPage] = useState<ListChangeSetsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const onSelect = (value: ChangeSetView | null) => {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setError('');
    setSelected(value);
  };
  useEffect(() => {
    setBusy(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [page.head]);
  const byRevision = new Map([...older, ...page.changeSets].map((set) => [set.revisionHash, set]));
  if (selected) byRevision.set(selected.revisionHash, selected);
  const sets = [...byRevision.values()].sort((a, b) => b.sequence - a.sequence);
  const current = selected ?? latest;
  const tail = lastPage?.head === page.head ? lastPage : page;
  const earlier = async () => {
    if (pending.current || tail.nextBeforeSequence === null) return;
    const request = new AbortController();
    pending.current = request;
    setError('');
    setBusy(true);
    try {
      const next = await window.horae.listChangeSets({
        taskId: page.taskId,
        limit: 20,
        beforeSequence: tail.nextBeforeSequence,
      });
      if (request.signal.aborted) return;
      setOlder((old) => [
        ...old.filter(
          (set) => !next.changeSets.some((item) => item.revisionHash === set.revisionHash),
        ),
        ...next.changeSets,
      ]);
      setLastPage(next);
      if (next.changeSets[0]) setSelected(next.changeSets[0]);
    } catch (failure) {
      if (!request.signal.aborted)
        setError(failure instanceof Error ? failure.message : t('无法读取更早的修改'));
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  return { sets, selected, current, busy, error, tail, earlier, onSelect };
}

export function ChangeScope({
  sets,
  selected,
  current,
  busy,
  error,
  tail,
  earlier,
  onSelect,
}: ReturnType<typeof useChangeHistory>) {
  return (
    <>
      <label className="bench-scope bench-pill">
        <span>
          {busy ? t('正在读取…') : selected ? t('版本') + ' ' + selected.sequence : t('最近修改')}
        </span>
        <Icon name="chevron-down" size={13} />
        <span
          className="bench-counts"
          title={current.partial ? t('仅统计可精确比较的行数') : t('增删行数')}
        >
          <b>+{current.totalAdded.toLocaleString()}</b>
          <em>−{current.totalRemoved.toLocaleString()}</em>
          {current.partial && <small>{t('部分')}</small>}
        </span>
        <select
          aria-label={t('选择修改版本')}
          disabled={sets.length === 1 && !tail.hasMore}
          value={selected?.revisionHash ?? ''}
          onChange={(event) => {
            if (event.target.value === 'older') void earlier();
            else onSelect(sets.find((set) => set.revisionHash === event.target.value) ?? null);
          }}
        >
          <option value="">{t('最近修改')}</option>
          {sets
            .filter((set, index) => index > 0 || selected?.revisionHash === set.revisionHash)
            .map((set) => (
              <option key={set.revisionHash} value={set.revisionHash}>
                {t('版本')} {set.sequence}
              </option>
            ))}
          {tail.hasMore && (
            <option value="older" disabled={busy}>
              {t('查看更早的修改…')}
            </option>
          )}
        </select>
      </label>
      {error && (
        <span className="bench-scope-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
