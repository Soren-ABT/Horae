import { t, useInterfaceLanguage } from '../../i18n.js';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import { highlightCode, highlightEnd } from './code-highlight.js';
import { useCodeReadingPosition } from './code-reading-position.js';
import './code-block.css';

const LANGUAGE_NAMES: Record<string, string> = {
  bash: 'bash',
  sh: 'shell',
  shell: 'shell',
  zsh: 'zsh',
  powershell: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  js: 'javascript',
  javascript: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  html: 'html',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  md: 'markdown',
  markdown: 'markdown',
  sql: 'sql',
  python: 'python',
  py: 'python',
  rust: 'rust',
  rs: 'rust',
  cpp: 'c++',
  cs: 'c#',
  go: 'go',
  diff: 'diff',
  text: 'text',
  txt: 'text',
};

export const CodeBlock = memo(function CodeBlock({
  code,
  language,
}: {
  code: string;
  language?: string;
}) {
  useInterfaceLanguage();
  const [copied, setCopied] = useState<{ text: string }>();
  const request = useRef(0);
  const [folded, setFolded] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const id = useId();
  const bodyId = useId();
  const body = code.replace(/\n$/, '');
  const lines = useMemo(() => {
    let count = 1;
    for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) count++;
    return count;
  }, [body]);
  const foldable = lines >= 12;
  const hidden = foldable && folded;
  const remember = useCodeReadingPosition(wrapped, hidden);
  const key = language?.toLowerCase() ?? 'text';
  const name = Object.hasOwn(LANGUAGE_NAMES, key) ? LANGUAGE_NAMES[key]! : (language ?? 'text');
  // Append-only output beyond the existing syntax budget should not recreate
  // all preceding tokens. Keep the grammar's entire prefix together.
  const prefix = body.slice(0, highlightEnd(body));
  const content = useMemo(
    () => (hidden ? null : highlightCode(prefix, key)),
    [prefix, key, hidden],
  );
  const changed = !!copied && copied.text !== body;
  const feedback = !copied ? '' : changed ? t('已复制当时的代码，内容已更新') : t('已复制代码');
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    const current = ++request.current;
    void window.horae
      .copyText({ text: body })
      .then(() => {
        if (current === request.current) setCopied({ text: body });
      })
      .catch((error) => {
        if (current !== request.current) return;
        setCopied(undefined);
        toast({ title: t('复制失败'), description: String(error), tone: 'error' });
      });
  };
  return (
    <figure
      className="code-block"
      data-foldable={foldable || undefined}
      aria-label={t('{language} 代码块', { language: name })}
    >
      <figcaption className="code-block-head">
        <span className="code-block-language" title={name}>
          {name}
        </span>
        <span className="code-block-receipt" aria-hidden="true">
          {copied && <span>{changed ? t('复制后有更新') : t('已复制')}</span>}
        </span>
        {foldable && (
          <button
            type="button"
            className="code-block-fold"
            aria-expanded={!folded}
            aria-controls={bodyId}
            aria-label={t(folded ? '展开{count} 行代码' : '折叠{count} 行代码', { count: lines })}
            onClick={(event) => {
              remember(event.currentTarget, 'fold');
              setFolded(!folded);
            }}
          >
            {t('{count} 行', { count: lines })} <Icon name="chevron-down" size={13} />
          </button>
        )}
        <button
          type="button"
          className="code-block-wrap"
          aria-label={t('代码自动换行')}
          aria-controls={bodyId}
          aria-pressed={wrapped}
          title={wrapped ? t('取消自动换行') : t('自动换行')}
          onClick={(event) => {
            remember(event.currentTarget, 'wrap');
            setWrapped(!wrapped);
          }}
        >
          <Icon name="wrap" size={16} />
        </button>
        <button
          type="button"
          className="code-block-copy"
          aria-label={t('复制代码')}
          title={feedback || t('复制代码')}
          onClick={copy}
          aria-describedby={id}
        >
          <Icon name={copied ? 'check' : 'copy'} size={16} />
        </button>
        <span id={id} className="sr-only" role="status" aria-atomic="true">
          {feedback}
        </span>
      </figcaption>
      <pre id={bodyId} hidden={hidden} data-wrapped={wrapped || undefined}>
        <code className={language ? 'language-' + language : ''}>
          {content}
          {!hidden && prefix.length < body.length ? body.slice(prefix.length) : null}
        </code>
      </pre>
    </figure>
  );
});
