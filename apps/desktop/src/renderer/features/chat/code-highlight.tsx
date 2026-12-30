import type { ReactNode } from 'react';
import './code-highlight.css';

// Keep token colour independent from spelling, whitespace, wrapping and copy.
// Unterminated strings and comments are common during streaming. Match them
// through the current end so they do not blink between plain and highlighted.
const words = (list: string) => new Set(list.split(' '));
const js = words(
  'as async await break case catch class const continue default delete do else enum export extends finally for from function if implements import in instanceof interface let new of private protected public readonly return satisfies static switch this throw try type typeof var void while yield',
);
const python = words(
  'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield',
);
const sql = words(
  'all alter and as asc avg between by case cast coalesce count create cross delete desc distinct drop else end except exists from full group having in inner insert into is join left like limit max min not offset on or order outer over partition right row_number select set sum table then union update values when where with',
);
const shell = words('case do done elif else esac fi for function if in then while');
const literals = words('true false null undefined NaN Infinity True False None');
const string = /"(?:[^"\\\r\n]|\\[^\r\n])*"?|'(?:[^'\\\r\n]|\\[^\r\n])*'?/;
const backticks = /`(?:[^`\\]|\\[\s\S])*`?/;
const block = /\/\*[\s\S]*?(?:\*\/|$)/;
const hash = /#[^\r\n]*/;
const variable = /\$(?:\{[\w:.]+\}|[\w:.]+)/;
const number = /\b(?:0[xX][a-fA-F0-9]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/;
const identifier = /[A-Za-z_]\w*/;
const pattern = (...parts: RegExp[]) => new RegExp(parts.map((p) => p.source).join('|'), 'g');

const grammars = {
  latex: /\\(?:[a-zA-Z@]+\*?|[^\r\n])|%[^\r\n]*|\${1,2}|[{}]/g,
  js: pattern(/\/\/[^\r\n]*/, block, backticks, string, number, identifier),
  python: pattern(hash, /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/, string, number, identifier),
  sql: pattern(/--[^\r\n]*/, block, backticks, string, number, identifier),
  shell: pattern(hash, string, variable, identifier),
  json: pattern(string, number, identifier),
  jsonc: pattern(/\/\/[^\r\n]*/, block, string, number, identifier),
  diff: /^[+-][^\r\n]+/gm,
};
const languages = new Map<string, keyof typeof grammars>([
  ...['js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs', 'javascript', 'typescript'].map(
    (s) => [s, 'js'] as const,
  ),
  ...['bash', 'sh', 'shell', 'zsh', 'powershell', 'ps1', 'pwsh'].map((s) => [s, 'shell'] as const),
  ['py', 'python'],
  ['python', 'python'],
  ['sql', 'sql'],
  ['json', 'json'],
  ['jsonc', 'jsonc'],
  ['diff', 'diff'],
  ['patch', 'diff'],
  ['latex', 'latex'],
  ['tex', 'latex'],
]);

function classify(value: string, grammar: keyof typeof grammars) {
  if (grammar === 'latex') {
    if (value.startsWith('%')) return 'comment';
    if (value.startsWith('\\')) return 'keyword';
    return value.startsWith('$') ? 'number' : null;
  }
  if (grammar === 'diff') return value.startsWith('+') ? 'add' : 'remove';
  if (/^[#\/-]/.test(value)) return 'comment';
  if (/^['"`]/.test(value)) return 'string';
  if (value.startsWith('$')) return 'variable';
  if (/^\d/.test(value)) return 'number';
  if (grammar === 'shell') return shell.has(value) ? 'keyword' : null;
  if (grammar === 'sql') {
    const word = value.toLowerCase();
    return sql.has(word) ? 'keyword' : literals.has(word) ? 'number' : null;
  }
  if (literals.has(value)) return 'number';
  if (grammar === 'python' && python.has(value)) return 'keyword';
  if (grammar === 'js' && js.has(value)) return 'keyword';
  return null;
}

/** Never split a UTF-16 pair when switching from syntax tokens to raw text. */
export function highlightEnd(text: string) {
  const limit = 48 * 1024;
  if (text.length < limit) return text.length;
  return /[\uD800-\uDBFF]/.test(text.charAt(limit - 1)) ? limit - 1 : limit;
}

export function highlightCode(text: string, language: string): ReactNode {
  const grammar = languages.get(language.toLowerCase());
  if (!grammar) return text;
  // Bound both work per frame and DOM size for generated files or pasted logs.
  const pieces: ReactNode[] = [];
  let cursor = 0;
  const end = highlightEnd(text);
  for (const match of text.slice(0, end).matchAll(grammars[grammar])) {
    const value = match[0];
    const kind = classify(value, grammar);
    if (!kind) continue;
    const start = match.index;
    if (start > cursor) pieces.push(text.slice(cursor, start));
    pieces.push(
      <span className={'code-token is-' + kind} key={start}>
        {value}
      </span>,
    );
    cursor = start + value.length;
    if (pieces.length >= 2000) break;
  }
  if (!cursor) return text;
  if (cursor < text.length) pieces.push(text.slice(cursor));
  return pieces;
}
