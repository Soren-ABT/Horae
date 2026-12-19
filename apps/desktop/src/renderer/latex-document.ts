import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from './i18n.js';
import type { TexRevision, TexSyncPoint } from '../shared/document-workbench.js';
import type { Mode } from '../shared/types.js';

const example = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '',
  '\\begin{document}',
  '\\section{Introduction}',
  '\\[',
  '  E = mc^2',
  '\\]',
  '\\end{document}',
  '',
].join('\n');

export type LatexDocumentProps = {
  workMode: Mode;
  identity: string;
  active: boolean;
  initial?: { name: string; text: string };
  revision?: TexRevision;
};

type Source = {
  name: string;
  text: string;
  original: string;
  session: string | null;
  hash: string | null;
};

function restoreDraft(key: string, initial: LatexDocumentProps['initial']): Source {
  const original = initial?.text ?? example;
  const file = {
    name: initial?.name ?? 'main.tex',
    text: original,
    original,
    session: null,
    hash: null,
  };
  try {
    const draft = JSON.parse(localStorage.getItem(key) || 'null');
    if (draft && typeof draft.text === 'string' && typeof draft.name === 'string')
      return { ...file, name: draft.name, text: draft.text };
  } catch {
    // Draft storage is optional.
  }
  return file;
}

// Defer synchronous serialization during typing, but flush on close or navigation.
function useDraft(key: string, source: Source, dirty: boolean) {
  const pending = useRef<(() => void) | null>(null);
  useEffect(() => {
    const flush = () => pending.current?.();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [key]);
  useEffect(() => {
    pending.current = () => {
      pending.current = null;
      try {
        if (dirty)
          localStorage.setItem(key, JSON.stringify({ name: source.name, text: source.text }));
        else localStorage.removeItem(key);
      } catch {
        // Explicit file saving still works when storage is unavailable.
      }
    };
    if (!dirty) return pending.current();
    const timer = setTimeout(() => pending.current?.(), 220);
    return () => clearTimeout(timer);
  }, [key, source.name, source.text, dirty]);
}

type Build = {
  input: symbol;
  state: 'running' | 'failed' | 'ready';
  log: string;
  pdf: Uint8Array | null;
  sync?: TexSyncPoint[];
};

function useCompilation(source: Source, { revision, active, workMode }: LatexDocumentProps) {
  const [editor] = useState(() => crypto.randomUUID());
  const [preferences, setPreferences] = useState<Partial<Record<Mode, boolean>>>({});
  const auto = preferences[workMode] ?? workMode === 'research';
  const setAuto = (enabled: boolean) => setPreferences((old) => ({ ...old, [workMode]: enabled }));
  const [composing, setComposing] = useState(false);
  const [build, setBuild] = useState<Build | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const job = useRef<symbol | null>(null);
  const input = useMemo(
    () => Symbol(),
    [
      workMode,
      source.text,
      source.session,
      revision?.revisionHash,
      revision?.path,
      revision?.taskId,
    ],
  );
  const currentInput = useRef(input);
  const firstLoad = useRef(true);

  useLayoutEffect(() => {
    currentInput.current = input;
  }, [input]);
  useLayoutEffect(() => {
    firstLoad.current = true;
    setBuild(null);
    setComposing(false);
    return () => {
      clearTimeout(timer.current);
      job.current = null;
      void window.horae.documentWorkbench({ action: 'cancel', editor }).catch(() => {});
    };
  }, [editor, workMode]);

  async function compile(force: boolean) {
    if (job.current === input || composing) return;
    clearTimeout(timer.current);
    job.current = input;
    setBuild((last) => ({ input, state: 'running', pdf: last?.pdf ?? null, log: '' }));
    try {
      const result = await window.horae.documentWorkbench({
        action: 'compile',
        workMode,
        editor,
        text: source.text,
        session: source.session,
        force,
        ...(!source.session && revision ? { revision } : {}),
      });
      if (job.current !== input || currentInput.current !== input) return;
      if (result?.type === 'compiled')
        setBuild({
          input,
          state: 'ready',
          log: result.log,
          pdf: result.pdf,
          ...(result.sync?.length && { sync: result.sync }),
        });
      else {
        const log = result?.type === 'error' ? result.log : t('编译已停止。');
        setBuild((last) => ({ input, state: 'failed', log, pdf: last?.pdf ?? null }));
      }
    } catch (error) {
      if (job.current !== input || currentInput.current !== input) return;
      const log = error instanceof Error ? error.message : String(error);
      setBuild((last) => ({ input, state: 'failed', log, pdf: last?.pdf ?? null }));
    } finally {
      if (job.current === input) job.current = null;
    }
  }

  const upToDate = build?.input === input;
  useEffect(() => {
    if (!active || !auto || composing || upToDate) return;
    const delay = firstLoad.current ? 0 : source.text.length > 100_000 ? 650 : 320;
    timer.current = window.setTimeout(() => {
      firstLoad.current = false;
      void compile(false);
    }, delay);
    return () => clearTimeout(timer.current);
  }, [active, input, auto, composing, upToDate]);

  function reset() {
    firstLoad.current = true;
    job.current = null;
    setBuild(null);
    void window.horae.documentWorkbench({ action: 'cancel', editor }).catch(() => {});
  }

  return {
    editor,
    pdf: build?.pdf ?? null,
    sync: upToDate && workMode === 'research' && build.state === 'ready' ? build.sync : undefined,
    state: upToDate ? build.state : ('pending' as const),
    log: upToDate ? build.log : '',
    auto,
    setAuto,
    setComposing,
    compile: () => void compile(true),
    reset,
  };
}

export function useLatexDocument(props: LatexDocumentProps) {
  const key = 'horae.latex.draft.' + props.identity;
  const [source, setSource] = useState<Source>(() => restoreDraft(key, props.initial));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const dirty = source.text !== source.original;
  const compilation = useCompilation(source, props);
  useDraft(key, source, dirty);
  useEffect(
    () => () => {
      if (source.session)
        void window.horae
          .documentWorkbench({ action: 'release', session: source.session })
          .catch(() => {});
    },
    [source.session],
  );

  async function open() {
    if (dirty && !window.confirm(t('打开其他源文件将替换当前草稿，继续吗？'))) return;
    try {
      const next = await window.horae.documentWorkbench({ action: 'open', family: 'latex' });
      if (next?.type !== 'file' || next.kind !== 'tex') return;
      compilation.reset();
      setError('');
      setSource({
        name: next.name,
        text: next.data,
        original: next.data,
        session: next.session,
        hash: next.hash,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function save(asCopy = false) {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await window.horae.documentWorkbench({
        action: 'save',
        session: asCopy ? null : source.session,
        expected: asCopy ? null : source.hash,
        text: source.text,
      });
      if (result?.type === 'saved')
        setSource((old) =>
          old.session === source.session
            ? {
                ...old,
                session: result.session,
                hash: result.hash,
                name: result.name,
                original: source.text,
              }
            : old,
        );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function exportPdf() {
    if (compilation.state !== 'ready') return;
    setError('');
    try {
      await window.horae.documentWorkbench({ action: 'export', editor: compilation.editor });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return {
    source,
    edit: (text: string) => setSource((old) => ({ ...old, text })),
    compilation,
    error,
    saving,
    dirty,
    open,
    save,
    exportPdf,
  };
}
