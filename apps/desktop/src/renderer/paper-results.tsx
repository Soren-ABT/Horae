import { t } from './i18n.js';
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  Paper,
  PaperCard,
  PaperCardHeader,
  PaperLibraryRef,
} from '../../../../packages/contracts/src/paper-search.js';
import type { KnowledgeCollectionPage } from '../../../../packages/contracts/src/user-knowledge.js';
import { Icon } from './icons.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-document-preview.js';
import { relativeTime } from './relative-time.js';
import './paper-results.css';
import { PaperSourceCheck } from './paper-source-check.js';

type SearchTab = Pick<PaperCardHeader, 'id' | 'source' | 'query'>;
type PaperPage = { taskId: string; headers: PaperCardHeader[]; cards: PaperCard[]; error: string };
const emptyPage = (taskId: string): PaperPage => ({ taskId, headers: [], cards: [], error: '' });
const PaperResults = createContext<{
  headers: PaperCardHeader[];
  cards: PaperCard[];
  selected: string | null;
  open: (card: SearchTab) => void;
  watch: (id: string) => () => void;
  reload: () => Promise<void>;
  error: string;
}>({
  headers: [],
  cards: [],
  selected: null,
  open: () => {},
  watch: () => () => {},
  reload: async () => {},
  error: '',
});
export function PaperResultsProvider({
  taskId,
  turnIds,
  selected,
  open,
  children,
}: {
  taskId: string;
  turnIds: string[];
  selected: string | null;
  open: (card: SearchTab) => void;
  children: ReactNode;
}) {
  const [state, setState] = useState(() => emptyPage(taskId));
  const [watchers, setWatchers] = useState<Record<string, number>>({});
  const sequence = useRef(0);
  const turns = JSON.stringify([...new Set(turnIds)]);
  const details = JSON.stringify([
    ...new Set([...Object.keys(watchers), ...(selected ? [selected] : [])]),
  ]);
  const watch = useCallback((id: string) => {
    setWatchers((old) => ({ ...old, [id]: (old[id] ?? 0) + 1 }));
    return () =>
      setWatchers((old) => {
        const next = { ...old };
        if ((next[id] ?? 0) <= 1) delete next[id];
        else next[id] = next[id]! - 1;
        return next;
      });
  }, []);
  const reload = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const ids = JSON.parse(turns) as string[],
        reports = JSON.parse(details) as string[];
      const chunks: Promise<PaperCardHeader[]>[] = [];
      for (let i = 0; i < ids.length; i += 160)
        chunks.push(window.horae.paperCardHeaders({ taskId, turnIds: ids.slice(i, i + 160) }));
      const [headers, cards] = await Promise.all([
        Promise.all(chunks),
        Promise.all(reports.map((searchId) => window.horae.paperCards({ taskId, searchId }))),
      ]);
      if (sequence.current === request)
        setState({ taskId, headers: headers.flat(), cards: cards.flat(), error: '' });
    } catch (e) {
      if (sequence.current === request)
        setState((prev) => ({
          ...(prev.taskId === taskId ? prev : emptyPage(taskId)),
          error: e instanceof Error ? e.message : t('读取检索记录失败。'),
        }));
    }
  }, [taskId, turns, details]);
  useEffect(() => {
    if (turns === '[]' && details === '[]') {
      setState((previous) =>
        previous.headers.length || previous.cards.length || previous.error
          ? emptyPage(taskId)
          : previous,
      );
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    void reload();
    const off = window.horae.onChange(() => {
      if (timer === undefined)
        timer = setTimeout(() => {
          timer = undefined;
          void reload();
        }, 250);
    });
    return () => {
      off();
      clearTimeout(timer);
      sequence.current++;
    };
  }, [reload]);
  const page = state.taskId === taskId ? state : emptyPage(taskId);
  return (
    <PaperResults.Provider value={{ ...page, selected, open, watch, reload }}>
      {children}
    </PaperResults.Provider>
  );
}
export function PaperTurnResults({ turnId, fallback }: { turnId: string; fallback: ReactNode }) {
  const { headers } = useContext(PaperResults);
  const matches = headers.filter((card) => card.turnId === turnId);
  return matches.length ? (
    <>
      {matches.map((card) => (
        <InlinePapers key={card.id} card={card} />
      ))}
    </>
  ) : (
    fallback
  );
}
export function usePaperTurnIds() {
  return new Set(useContext(PaperResults).headers.map((row) => row.turnId));
}
function InlinePapers({ card }: { card: PaperCardHeader }) {
  const { open, selected, watch } = useContext(PaperResults);
  const [expanded, setExpanded] = useState(false);
  const side = selected === card.id;
  const show = expanded && !side;
  const area = useId();
  useEffect(() => (show ? watch(card.id) : undefined), [show, card.id, watch]);
  return (
    <section
      className={'paper-card' + (show ? ' expanded' : '')}
      aria-label={t('论文检索 ·') + ' ' + card.query}
    >
      <header className="paper-toolhead">
        <span className="paper-symbol" aria-hidden="true">
          <Icon name="search" size={15} />
        </span>
        <button
          aria-expanded={show}
          aria-controls={area}
          onClick={() => (side ? open(card) : setExpanded(!expanded))}
        >
          {t(side ? '已打开论文检索结果' : show ? '隐藏论文检索结果' : '显示论文检索结果')}{' '}
          <Icon name={show ? 'chevron-down' : 'chevron'} size={12} />
        </button>
        <button
          className="paper-icon"
          aria-label={t('在侧栏标签页中打开检索结果')}
          title={t('在侧栏标签页中打开')}
          onClick={() => open(card)}
        >
          <Icon name="external" size={13} />
        </button>
      </header>
      {show && (
        <div id={area}>
          <PaperDetail id={card.id} />
        </div>
      )}
      {!show && <CollectionNotice groups={card.collections} />}
    </section>
  );
}
function collectedGroups(card: PaperCard) {
  const groups = new Map<string, number>();
  for (const ref of Object.values(card.receipts))
    groups.set(ref.label, (groups.get(ref.label) ?? 0) + 1);
  return [...groups];
}
function CollectionNotice({ groups }: { groups: [string, number][] }) {
  return (
    <>
      {groups.map(([label, n]) => (
        <p className="paper-saved" key={label}>
          <Icon name="check" size={13} />{' '}
          {t('{count} 篇已收录到「{name}」', { count: n, name: label })}
        </p>
      ))}
    </>
  );
}
function PaperDetail({ id, detailed = false }: { id: string; detailed?: boolean }) {
  const { cards, error, reload } = useContext(PaperResults),
    card = cards.find((c) => c.id === id);
  return (
    <>
      {card ? (
        <PaperReport card={card} detailed={detailed} />
      ) : error ? (
        <p role="alert">
          {error} <button onClick={() => void reload()}>{t('重试')}</button>
        </p>
      ) : (
        <p role="status">{t('正在读取检索记录…')}</p>
      )}
    </>
  );
}
export function PaperDock({ id }: { id: string }) {
  return (
    <section className="paper-dock" aria-label={t('论文检索标签页')}>
      <PaperDetail id={id} detailed />
    </section>
  );
}
const browse = (url: string) =>
  window.dispatchEvent(new CustomEvent('horae-open-browser', { detail: url, cancelable: true }));
function paperKey(p: Paper, n: number) {
  const last =
    (p.authors[0] ?? '')
      .trim()
      .split(/[\s,]+/u)
      .at(-1) ?? '';
  return (last ? last.slice(0, 3) : 'P') + (p.year ? String(p.year).slice(-2) : '') + '·' + n;
}
function usePaperReport(card: PaperCard, detailed: boolean) {
  const { reload } = useContext(PaperResults);
  const [state, setState] = useState({
    limit: detailed ? 40 : 5,
    more: detailed,
    goal: detailed,
    full: false,
  });
  const [rows, setRows] = useState<Set<number>>(new Set()),
    [ranked, setRanked] = useState(false);
  const [busy, setBusy] = useState<number | null>(null),
    [error, setError] = useState('');
  const [preview, setPreview] = useState<{
    doc: KnowledgeCollectionPage['documents'][number];
    summary: KnowledgeCollectionPage['summary'];
  } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null),
    root = useRef<HTMLDivElement>(null);
  const prefix = useId();
  useEffect(() => {
    if (state.full) dialog.current?.showModal();
  }, [state.full]);
  const toggle = (n: number) =>
    setRows((old) => {
      const next = new Set(old);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  const jump = (n: number) => {
    if (!card.papers[n - 1]) return;
    setState((s) => ({ ...s, limit: 40 }));
    setRows((old) => new Set([...old, n]));
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLElement>('[data-paper-ordinal="' + n + '"]')
        ?.scrollIntoView({ block: 'nearest' }),
    );
  };
  const openFile = async (ref: PaperLibraryRef) => {
    try {
      const page = await window.horae.getKnowledgeCollection({
        collectionId: ref.collectionId,
        generationHash: ref.generationHash,
      });
      const doc = page.documents.find((d) => d.id === ref.documentId);
      if (!doc) throw new Error(t('未找到已收录的原件。'));
      setPreview({ doc, summary: page.summary });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('打开原件失败。'));
    }
  };
  const storePaper = async (ordinal: number, attach = false) => {
    setBusy(ordinal);
    setError('');
    try {
      const selection = { taskId: card.taskId, searchId: card.id, ordinal };
      await (attach ? window.horae.attachPaperPdf(selection) : window.horae.savePaper(selection));
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('收录失败，请重试。'));
    } finally {
      setBusy(null);
    }
  };
  const ordered = card.papers.map((paper, i) => ({
    paper,
    n: i + 1,
    assessment: card.review?.assessments.find((a) => a.ordinal === i + 1),
  }));
  if (ranked)
    ordered.sort((a, b) => (b.assessment?.score ?? -1) - (a.assessment?.score ?? -1) || a.n - b.n);
  const summary = card.review?.summary ?? '';
  const snippet =
    state.more || state.full
      ? summary
      : summary.length > 170
        ? summary.slice(0, 170) + '…'
        : summary;
  return {
    card,
    state,
    setState,
    rows,
    ranked,
    setRanked,
    busy,
    error,
    preview,
    setPreview,
    dialog,
    root,
    prefix,
    toggle,
    jump,
    openFile,
    storePaper,
    ordered,
    summary,
    snippet,
    reload,
  };
}
type PaperReportState = ReturnType<typeof usePaperReport>;
function PaperHeading({ report }: { report: PaperReportState }) {
  const { card, state, setState, jump, summary, snippet } = report;
  return (
    <>
      <header className="paper-report-title">
        <h3>
          {t('论文检索 ·')} {card.query}
        </h3>
        <button
          className="paper-icon"
          title={state.full ? t('退出全屏') : t('全屏查看')}
          aria-label={state.full ? t('退出全屏') : t('全屏查看')}
          onClick={() => setState((s) => ({ ...s, full: !s.full }))}
        >
          <Icon name={state.full ? 'restore' : 'maximize'} size={16} />
        </button>
      </header>
      <div className="paper-meta">
        {card.source} · {relativeTime(card.createdAt)} ·{' '}
        {card.total !== null && card.total > card.papers.length
          ? t('共 {total} 条，本次取回 {length} 篇', {
              total: String(card.total),
              length: String(card.papers.length),
            })
          : t('{length} 篇', { length: String(card.papers.length) })}{' '}
        ·{' '}
        <button
          aria-expanded={state.goal}
          onClick={() => setState((s) => ({ ...s, goal: !s.goal }))}
        >
          {t('检索目标')} <Icon name="chevron-down" size={11} />
        </button>
      </div>
      {state.goal && <blockquote>{card.goal || card.query}</blockquote>}
      {snippet && (
        <div className="paper-synthesis">
          {snippet.split(/(\[\d+\])/gu).map((s, i) => {
            const ref = /^\[(\d+)\]$/.exec(s);
            return ref && card.papers[Number(ref[1]) - 1] ? (
              <button key={i} onClick={() => jump(Number(ref[1]))}>
                {s}
              </button>
            ) : (
              <Fragment key={i}>{s}</Fragment>
            );
          })}
          {summary.length > 170 && !state.full && (
            <button
              className="paper-more-text"
              aria-expanded={state.more}
              onClick={() => setState((s) => ({ ...s, more: !s.more }))}
            >
              {state.more ? t('收起综述') : t('展开综述')}
            </button>
          )}
        </div>
      )}
    </>
  );
}
function PaperResultRow({
  report,
  entry,
}: {
  report: PaperReportState;
  entry: PaperReportState['ordered'][number];
}) {
  const { card, rows, prefix, toggle, busy, openFile, storePaper } = report;
  const { paper: p, n, assessment } = entry;

  const receipt = card.receipts[p.id],
    opened = rows.has(n),
    ref = paperKey(p, n);
  return (
    <Fragment>
      <tr data-paper-ordinal={n}>
        <td>
          <button
            className="paper-ref"
            aria-expanded={opened}
            aria-controls={opened ? prefix + '-' + n : undefined}
            onClick={() => toggle(n)}
            aria-label={t('第 {number} 篇详情', { number: n })}
          >
            [{ref}]
          </button>
        </td>
        <td>
          {assessment ? (
            <span
              className="paper-match"
              title={t('Agent 相关性评分（满分 100） ·') + ' ' + assessment.reason}
            >
              {assessment.score}
            </span>
          ) : (
            '—'
          )}
        </td>
        <td>{p.year ?? '—'}</td>
        <td>
          {p.citations !== null && p.year ? (
            <span className="paper-cites">
              {Number(
                (
                  p.citations / Math.max(1, Number(card.createdAt.slice(0, 4)) - p.year + 1)
                ).toFixed(1),
              )}
            </span>
          ) : (
            '—'
          )}
        </td>
        <td>
          <button
            className="paper-title"
            aria-expanded={opened}
            aria-controls={opened ? prefix + '-' + n : undefined}
            onClick={() => toggle(n)}
          >
            {p.title}
          </button>
          <small>{[p.authors.slice(0, 3).join(', '), p.venue].filter(Boolean).join(' · ')}</small>
        </td>
        <td>
          <button
            className="paper-pdf"
            disabled={busy !== null}
            onClick={() =>
              receipt?.pdf
                ? void openFile(receipt.pdf)
                : p.pdf
                  ? browse(p.pdf)
                  : void storePaper(n, true)
            }
          >
            {p.pdf || receipt?.pdf ? 'PDF' : t('补充 PDF')}
          </button>
        </td>
      </tr>
      {opened && (
        <tr>
          <td colSpan={6}>
            <div className="paper-detail" id={prefix + '-' + n}>
              <strong>
                {t('第 {number} 篇', { number: n })}
                {assessment ? ' ' + t('· 参考价值') : ''}
              </strong>
              {assessment && <p>{assessment.reason}</p>}
              {p.abstract && <p>{p.abstract}</p>}
              <PaperSourceCheck card={card} ordinal={n} browse={browse} reload={report.reload} />
              <div className="paper-actions">
                <button onClick={() => browse(p.url)}>{t('来源页面 ↗')}</button>
                {receipt && (
                  <button onClick={() => void openFile(receipt.metadata)}>
                    {t('已收录到「{name}」', { name: receipt.label })}
                  </button>
                )}
                {!receipt && (
                  <button disabled={busy !== null} onClick={() => void storePaper(n)}>
                    {busy === n ? t('正在收录…') : t('收录到资料库')}
                  </button>
                )}
                {receipt && !receipt.pdf && (
                  <>
                    <span>
                      {receipt.pdfState === 'failed'
                        ? t('PDF 未导入')
                        : receipt.pdfState === 'importing'
                          ? t('PDF 导入中')
                          : t('已保存题录')}
                    </span>
                    {p.pdf && (
                      <button disabled={busy !== null} onClick={() => void storePaper(n)}>
                        {t('重试 PDF')}
                      </button>
                    )}
                    <button disabled={busy !== null} onClick={() => void storePaper(n, true)}>
                      {t('补充 PDF')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}
function PaperTable({ report }: { report: PaperReportState }) {
  const { ordered, state, ranked, setRanked } = report;
  return !ordered.length ? (
    <p>{t('本次检索没有找到论文。')}</p>
  ) : (
    <div className="paper-table-wrap">
      <table
        className="paper-table"
        data-scores={ordered.some((row) => !!row.assessment)}
        data-citations={ordered.some(
          (row) => row.paper.citations !== null && row.paper.year !== null,
        )}
      >
        <thead>
          <tr>
            <th>{t('引用')}</th>
            <th aria-sort={ranked ? 'descending' : 'none'}>
              <button
                onClick={() => setRanked((value) => !value)}
                title={t('按 Agent 相关性评分排序 · 满分 100')}
              >
                {t('相关性')}
                {ranked ? ' ↓' : ''}
              </button>
            </th>
            <th>{t('年份')}</th>
            <th title={t('总引用数除以发表至检索年份的年数（含发表年）')}>{t('年均引用')}</th>
            <th>{t('论文')}</th>
            <th aria-label={t('原文')} />
          </tr>
        </thead>
        <tbody>
          {ordered.slice(0, state.full ? 40 : state.limit).map((entry) => (
            <PaperResultRow key={entry.paper.id} report={report} entry={entry} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
function PaperReport({ card, detailed = false }: { card: PaperCard; detailed?: boolean }) {
  const report = usePaperReport(card, detailed);
  const { state, setState, root, ordered, error, preview, setPreview, dialog } = report;
  const content = (
    <div className="paper-report" ref={root}>
      <PaperHeading report={report} />
      <PaperTable report={report} />
      {!state.full && state.limit < ordered.length && (
        <button
          className="paper-next"
          onClick={() => setState((s) => ({ ...s, limit: s.limit + 10 }))}
        >
          {t('再显示 {count} 篇', { count: Math.min(10, ordered.length - state.limit) })}{' '}
          <Icon name="chevron-down" size={12} />
        </button>
      )}
      <CollectionNotice groups={collectedGroups(card)} />
      {error && <p role="alert">{error}</p>}
      {preview && (
        <KnowledgeDocumentPreview
          document={preview.doc}
          collection={preview.summary}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
  return state.full
    ? createPortal(
        <dialog
          className="paper-full"
          ref={dialog}
          onCancel={() => setState((s) => ({ ...s, full: false }))}
          aria-label={t('全屏论文检索')}
        >
          {content}
        </dialog>,
        document.body,
      )
    : content;
}
