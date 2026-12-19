import { locale, t } from './i18n.js';
import { useState } from 'react';
import type { PaperCard } from '../../../../packages/contracts/src/paper-search.js';
import { Icon } from './icons.js';
export function PaperSourceCheck({
  card,
  ordinal,
  browse,
  reload,
}: {
  card: PaperCard;
  ordinal: number;
  browse: (url: string) => unknown;
  reload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const check = card.checks?.[ordinal];
  const run = async () => {
    setBusy(true);
    setError('');
    try {
      await window.horae.checkPaper({ taskId: card.taskId, searchId: card.id, ordinal });
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="paper-source-check" aria-label={t('论文来源与相关性')}>
      <button className="source-check-trigger" disabled={busy} onClick={() => void run()}>
        <Icon name={check ? 'refresh' : 'link'} size={13} />
        {busy ? t('正在核查…') : check ? t('重新核查') : t('核查来源与相关性')}
      </button>
      {error && <p role="alert">{error}</p>}
      {check && (
        <>
          <ul>
            {check.sources.map((s) => (
              <li key={s.source}>
                <span>
                  {s.url ? (
                    <button onClick={() => browse(s.url!)} title={s.title}>
                      {s.source} ↗
                    </button>
                  ) : (
                    s.source
                  )}
                </span>
                <span>{s.reason}</span>
              </li>
            ))}
          </ul>
          <p className="paper-terms">
            {t('标题命中')} {check.inTitle.join(t('、')) || '—'}
            <br />
            {t('摘要命中')} {check.inAbstract.join(t('、')) || '—'}
          </p>
          <small>
            {t('按本次检索词比对 ·')} {new Date(check.checkedAt).toLocaleDateString(locale())}
          </small>
        </>
      )}
    </section>
  );
}
