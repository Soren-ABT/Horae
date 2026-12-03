import type { ReactNode } from 'react';

const CODE_PATH = /\.(tsx?|jsx?|json|css|html|md|sql|py|rs|go|ya?ml)$/i;
const TOKEN =
  /(\/\/[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b(?:const|let|var|if|else|return|new|this|null|true|false|function|export|import|from|class|extends|type|interface|await|async|for|of|in|throw|try|catch|switch|case|default|void|public|private|readonly)\b|\b\d+(?:\.\d+)?\b)/g;

export function highlight(text: string, path: string): ReactNode {
  if (!CODE_PATH.test(path)) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index ?? 0;
    if (start > cursor) parts.push(text.slice(cursor, start));
    const value = match[0];
    const kind = value.startsWith('//')
      ? 'comment'
      : /^['"`]/.test(value)
        ? 'string'
        : /^\d/.test(value)
          ? 'number'
          : 'keyword';
    parts.push(
      <span className={'workbench-token is-' + kind} key={start}>
        {value}
      </span>,
    );
    cursor = start + value.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}
