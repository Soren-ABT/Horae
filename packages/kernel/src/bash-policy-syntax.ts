import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';
import type { Node, Parser } from '@vscode/tree-sitter-wasm';
import { WORKSPACE_EXECUTION_DIRECTORY } from '../../contracts/src/execution.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';

type Word = string | null;
export type BashStatus = 'READY' | 'PARTIAL' | 'INVALID' | 'LIMIT' | 'UNAVAILABLE';

export interface BashInspection {
  status: BashStatus;
  commands: Word[][];
  /** Undefined targets are outside the mounted working copy. Null means unresolved. */
  redirects: Array<string | null | undefined>;
  opaque: boolean;
}

const limits = { sourceBytes: 32768, nodes: 7000, nested: 4, milliseconds: 60 };
const inlineShells = new Set(['bash', 'sh', 'dash', 'ash']);
const otherShells = new Set(['zsh', 'ksh', 'fish']);
const dynamicCommands = new Set(['.', 'source', 'eval', 'alias', 'trap', 'xargs']);
const changeDirectory = new Set(['cd', 'pushd', 'popd']);
const fdOperator = new Set(['<&', '>&']);
const backtick = String.fromCodePoint(96);

async function initialize(): Promise<Parser | null> {
  try {
    const require = createRequire(import.meta.url);
    const directory = dirname(require.resolve('@vscode/tree-sitter-wasm'));
    const { Parser, Language } =
      require('@vscode/tree-sitter-wasm') as typeof import('@vscode/tree-sitter-wasm');
    await Parser.init({ locateFile: (file) => join(directory, file) });
    return new Parser().setLanguage(await Language.load(join(directory, 'tree-sitter-bash.wasm')));
  } catch {
    // Only affected tool rules need a fail-closed response if a packaged asset is unavailable.
    return null;
  }
}

const parser = await initialize();
const nameOf = (word: Word | undefined) =>
  word == null ? '' : posix.basename(word).replace(/\.exe$/i, '');

/** Resolve words that have one literal argv value. Expansion is left to Bash at execution. */
function staticWord(raw: string): Word {
  let text = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else text += char;
      continue;
    }
    if (char === '\\') {
      const next = raw[i + 1];
      if (next === undefined) return null;
      if (quote === '"' && !'\\$"\n'.includes(next) && next !== backtick) text += char;
      else {
        i++;
        if (next !== '\n') text += next;
      }
      continue;
    }
    if (char === '"' || (char === "'" && !quote)) {
      quote = quote === char ? null : char;
      continue;
    }
    if (char === '$' || char === backtick || (!quote && /[\s*?[\]{}~<>]/.test(char))) return null;
    text += char;
  }
  return quote ? null : text;
}

/** Unwrap the common literal executable forms without executing any part of the request. */
function unwrap(words: Word[]): Word[] | null {
  const name = nameOf(words[0]);
  if (name === 'env') {
    let i = 1;
    for (; i < words.length; i++) {
      const word = words[i];
      if (word === '--') return words.slice(i + 1);
      if (word === '-i' || word === '--ignore-environment') continue;
      if (typeof word === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      return typeof word === 'string' && !word.startsWith('-') ? words.slice(i) : null;
    }
    return [];
  }
  if (
    name === 'command' ||
    name === 'exec' ||
    name === 'builtin' ||
    name === 'nohup' ||
    name === 'time'
  ) {
    const flag = words[1];
    if (name === 'command' && (flag === '-v' || flag === '-V')) return [];
    if (flag === '--' || ((name === 'command' || name === 'time') && flag === '-p'))
      return words.slice(2);
    return flag === null || flag?.startsWith('-') ? null : words.slice(1);
  }
  return words;
}

function unwrapCommands(words: Word[], collected: Word[][]): Word[] | null {
  let current = words;
  for (let depth = 0; depth <= limits.nested; depth++) {
    if (
      nameOf(current[0]) === 'env' &&
      current.some((word) => word && /^(?:BASH_ENV|ENV)=/.test(word))
    )
      return null;
    const inner = unwrap(current);
    if (!inner || inner === current) return inner;
    if (inner.length) collected.push(inner);
    current = inner;
  }
  return null;
}

function inlineSource(words: Word[]) {
  let opaque = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === null || word === undefined || word === '--') break;
    if (word === '--noprofile' || word === '--norc' || word === '--posix') continue;
    if (word === '--login') {
      opaque = true;
      continue;
    }
    if (!/^-[ceufxnvil]+$/.test(word)) break;
    if (word.includes('l') || word.includes('i')) opaque = true;
    if (word.includes('c')) return { script: words[i + 1] ?? null, opaque };
  }
  return { script: null, opaque: true };
}

interface Analysis extends BashInspection {
  remainingBytes: number;
  remainingNodes: number;
  deadline: number;
  movingDirectory: boolean;
}

function incomplete(state: Analysis, status: Exclude<BashStatus, 'READY'>) {
  if (state.status === 'READY' || state.status === 'PARTIAL') state.status = status;
  state.opaque ||= status !== 'PARTIAL';
}

function analyzeCommand(state: Analysis, node: Node, suffix: Node[], depth: number): void {
  const name = node.childForFieldName('name');
  if (!name) {
    state.opaque = true;
    incomplete(state, 'PARTIAL');
    return;
  }
  const args = [...node.childrenForFieldName('argument'), ...suffix]
    .filter((word): word is Node => word !== null)
    .sort((a, b) => a.startIndex - b.startIndex);
  const argv = [name, ...args].map((word) => staticWord(word.text));
  state.commands.push(argv);
  const command = unwrapCommands(argv, state.commands);
  if (argv.includes(null)) incomplete(state, 'PARTIAL');
  const executable = nameOf(command?.[0]);
  if (changeDirectory.has(executable)) state.movingDirectory = true;
  if (
    !command ||
    command[0] === null ||
    dynamicCommands.has(executable) ||
    otherShells.has(executable)
  ) {
    state.opaque = true;
    incomplete(state, 'PARTIAL');
  } else if (inlineShells.has(executable)) readInline(state, command, depth + 1);
}

function redirectCommand(node: Node): Node | null {
  let command = node.parent;
  while (command) {
    if (command.type === 'command') return command;
    if (command.type === 'redirected_statement') command = command.childForFieldName('body');
    else if (command.type === 'pipeline' || command.type === 'list')
      command = command.lastNamedChild;
    else return null;
  }
  return null;
}

function analyzeRedirect(
  state: Analysis,
  node: Node,
  trailingArguments: Map<number, Node[]>,
): void {
  const [target, ...suffix] = node
    .childrenForFieldName('destination')
    .filter((child): child is Node => child !== null);
  const path = target ? staticWord(target.text) : null;
  const duplicate = node.children.some((child) => child && fdOperator.has(child.type));
  if (!duplicate || path === null || !/^(?:\d+|-)$/.test(path)) state.redirects.push(path);
  if (path === null) incomplete(state, 'PARTIAL');
  // The grammar reports both the redirect's first operand and later argv as destinations.
  if (!suffix.length) return;
  const command = redirectCommand(node);
  if (!command) {
    state.opaque = true;
    incomplete(state, 'PARTIAL');
  } else {
    const previous = trailingArguments.get(command.id) ?? [];
    previous.push(...suffix);
    trailingArguments.set(command.id, previous);
  }
}

function readTree(state: Analysis, root: Node, depth: number): void {
  const pending = [root];
  const commands: Node[] = [];
  const trailingArguments = new Map<number, Node[]>();
  while (pending.length) {
    if (performance.now() >= state.deadline) {
      incomplete(state, 'LIMIT');
      return;
    }
    const node = pending.pop()!;
    if (node.type === 'command') commands.push(node);
    else if (node.type === 'file_redirect') analyzeRedirect(state, node, trailingArguments);
    else if (node.type === 'variable_assignment' && /^(?:BASH_ENV|ENV)=/.test(node.text)) {
      state.opaque = true;
      incomplete(state, 'PARTIAL');
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) pending.push(child);
    }
  }
  for (const command of commands) {
    if (performance.now() >= state.deadline) {
      incomplete(state, 'LIMIT');
      return;
    }
    analyzeCommand(state, command, trailingArguments.get(command.id) ?? [], depth);
  }
}

function readInline(state: Analysis, argv: Word[], depth: number): void {
  const { script, opaque } = inlineSource(argv);
  if (opaque || script === null) {
    state.opaque = true;
    incomplete(state, 'PARTIAL');
  }
  if (script === null) return;
  state.remainingBytes -= Buffer.byteLength(script);
  if (depth > limits.nested || state.remainingBytes < 0 || performance.now() >= state.deadline) {
    incomplete(state, 'LIMIT');
    return;
  }
  if (!parser) {
    incomplete(state, 'UNAVAILABLE');
    return;
  }
  const tree = parser.parse(script, null, {
    progressCallback: () => performance.now() >= state.deadline,
  });
  if (!tree) {
    parser.reset();
    incomplete(state, 'LIMIT');
    return;
  }
  try {
    const root = tree.rootNode;
    state.remainingNodes -= root.descendantCount;
    if (state.remainingNodes < 0) incomplete(state, 'LIMIT');
    else if (root.hasError) incomplete(state, 'INVALID');
    else readTree(state, root, depth);
  } finally {
    tree.delete();
  }
}

export function inspectBash(argv: string[], cwdRelative?: string): BashInspection | undefined {
  const commands: Word[][] = [];
  const command = unwrapCommands(argv, commands);
  const shell = nameOf(command?.[0]);
  if (command && !inlineShells.has(shell) && !otherShells.has(shell)) return undefined;
  const state: Analysis = {
    status: 'READY',
    commands,
    redirects: [],
    opaque: false,
    movingDirectory: false,
    remainingBytes: limits.sourceBytes,
    remainingNodes: limits.nodes,
    deadline: performance.now() + limits.milliseconds,
  };
  if (!command || otherShells.has(shell)) {
    state.opaque = true;
    incomplete(state, 'PARTIAL');
  } else {
    readInline(state, command, 0);
  }
  const workspace = WORKSPACE_EXECUTION_DIRECTORY;
  const cwd = posix.join(workspace, cwdRelative ?? '');
  const redirects = state.redirects.map((target) => {
    if (target == null || (state.movingDirectory && !target.startsWith('/'))) return null;
    const absolute = posix.resolve(cwd, target);
    if (absolute === workspace) return '';
    if (!absolute.startsWith(workspace + '/')) return undefined;
    const checked = ProjectPathSchema.safeParse(absolute.slice(workspace.length + 1));
    return checked.success ? checked.data : null;
  });
  if (redirects.includes(null)) incomplete(state, 'PARTIAL');
  return { status: state.status, commands: state.commands, redirects, opaque: state.opaque };
}
