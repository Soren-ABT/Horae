import { useId, useState, type ReactNode } from 'react';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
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
  go: 'go',
  diff: 'diff',
  text: 'text',
  txt: 'text',
};

const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh', 'powershell', 'ps1', 'pwsh']);

type Token = { text: string; kind?: 'string' | 'variable' | 'comment' };

/**
 * A deliberately small highlighter for the languages the harness actually shows
 * in transcripts. It only colours what it can prove from the text (strings,
 * shell variables, comments); everything else stays foreground, rather than
 * guessing a grammar and mis-colouring a path.
 */
function tokenizeShell(source: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\$[A-Za-z_][\w:.]*|#[^\n]*)/g;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    const value = match[0];
    if (start > cursor) tokens.push({ text: source.slice(cursor, start) });
    const kind = value.startsWith('$') ? 'variable' : value.startsWith('#') ? 'comment' : 'string';
    tokens.push({ text: value, kind });
    cursor = start + value.length;
  }
  if (cursor < source.length) tokens.push({ text: source.slice(cursor) });
  return tokens;
}

function renderTokens(tokens: Token[]): ReactNode[] {
  return tokens.map((token, index) =>
    token.kind ? (
      <span className={'code-token is-' + token.kind} key={index}>
        {token.text}
      </span>
    ) : (
      <span key={index}>{token.text}</span>
    ),
  );
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
  const [copied, setCopied] = useState(false);
  const [folded, setFolded] = useState(false);
  const id = useId();
  const bodyId = useId();
  const body = code.replace(/\n$/, '');
  const lines = body.split('\n').length;
  const foldable = lines >= 12;
  const name = language ? (LANGUAGE_NAMES[language.toLowerCase()] ?? language) : 'text';
  const shell = !!language && SHELL_LANGUAGES.has(language.toLowerCase());
  const copy = () => {
    void window.horae
      .copyText({ text: body })
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch((error) => toast({ title: '复制失败', description: String(error), tone: 'error' }));
  };
  return (
    <figure
      className="code-block"
      data-foldable={foldable || undefined}
      aria-label={name + ' 代码块'}
    >
      <figcaption className="code-block-head">
        <span className="code-block-language">{name}</span>
        {foldable && (
          <button
            type="button"
            className="code-block-fold"
            aria-expanded={!folded}
            aria-controls={bodyId}
            aria-label={(folded ? '展开' : '折叠') + lines + ' 行代码'}
            onClick={() => setFolded(!folded)}
          >
            {lines} 行 <Icon name="chevron-down" size={13} />
          </button>
        )}
        <button
          type="button"
          className="code-block-copy"
          aria-label={copied ? '已复制代码' : '复制代码'}
          title={copied ? '已复制' : '复制代码'}
          onClick={copy}
          aria-describedby={id}
        >
          <Icon name={copied ? 'check' : 'copy'} size={16} />
        </button>
        <span id={id} className="sr-only" aria-live="polite">
          {copied ? '已复制代码' : ''}
        </span>
      </figcaption>
      <pre id={bodyId} hidden={foldable && folded}>
        <code className={language ? 'language-' + language : ''}>
          {shell ? renderTokens(tokenizeShell(body)) : body}
        </code>
      </pre>
    </figure>
  );
}
