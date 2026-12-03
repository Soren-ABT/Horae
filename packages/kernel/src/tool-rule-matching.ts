import type { ToolRule, ToolRuleLayer, ToolRuleView } from '../../contracts/src/tool-rules.js';
import { inspectBash, type BashInspection } from './bash-policy-syntax.js';

export interface ToolRuleCall {
  name: string;
  arguments: unknown;
}

function covers(prefix: string, path: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(prefix + '/');
}

function hitsPath(pattern: string, path: string): boolean {
  if (pattern === '**') return true;
  const directory = pattern.endsWith('/**');
  const value = path.toLowerCase();
  const target = (directory ? pattern.slice(0, -3) : pattern).toLowerCase();
  return directory ? covers(target, value) : target === value;
}

function matchesPath(pattern: string, call: ToolRuleCall, entireCall: boolean): boolean {
  // Workspace manifests have case-insensitive unique paths, including on Windows.
  const args = call.arguments as {
    path?: string;
    pathPrefix?: string;
    edits?: ReadonlyArray<{ path: string }>;
    exportPaths?: string[];
  };
  const hit = (path: string) => hitsPath(pattern, path);
  if (call.name.endsWith('.list') || call.name.endsWith('.search')) {
    if (pattern === '**') return true;
    const directory = pattern.endsWith('/**');
    const target = (directory ? pattern.slice(0, -3) : pattern).toLowerCase();
    const prefix = args.pathPrefix?.toLowerCase() ?? '';
    // Any overlap can expose the guarded paths, including a scan from the root.
    return covers(prefix, target) || (directory && covers(target, prefix));
  }
  const paths = args.edits?.map(({ path }) => path) ?? args.exportPaths;
  if (!paths) return !!args.path && hit(args.path);
  return entireCall ? paths.length > 0 && paths.every(hit) : paths.some(hit);
}

function matchesDirectCall(rule: ToolRule, call: ToolRuleCall): boolean {
  const selector = rule.selector;
  if (!selector) return true;
  if (selector.kind === 'path') return matchesPath(selector.pattern, call, rule.action === 'ALLOW');
  const { argv } = call.arguments as { argv?: readonly string[] };
  return (
    !!argv &&
    (selector.kind === 'argv'
      ? argv.length === selector.words.length
      : argv.length >= selector.words.length) &&
    selector.words.every((word, i) => argv[i] === word)
  );
}

type Match = 'MATCH' | 'POSSIBLE' | 'NONE';
type Subject =
  | { kind: 'direct'; call: ToolRuleCall }
  | { kind: 'command'; argv: Array<string | null> }
  | { kind: 'redirect'; path: string | null | undefined }
  | { kind: 'opaque' };

function commandMatch(argv: Array<string | null>, words: string[], exact: boolean): Match {
  for (let i = 0; i < words.length; i++) {
    const actual = argv[i];
    // An expansion here could produce zero, one, or several words.
    if (actual === null) return 'POSSIBLE';
    if (actual !== words[i]) return 'NONE';
  }
  if (!exact || argv.length === words.length) return 'MATCH';
  return argv.slice(words.length).every((word) => word === null) ? 'POSSIBLE' : 'NONE';
}

function matchSubject(rule: ToolRule, subject: Subject): Match {
  if (subject.kind === 'direct') return matchesDirectCall(rule, subject.call) ? 'MATCH' : 'NONE';
  const selector = rule.selector;
  if (!selector) return 'NONE';
  if (subject.kind === 'opaque') return 'POSSIBLE';
  if (subject.kind === 'redirect') {
    if (selector.kind !== 'path' || subject.path === undefined) return 'NONE';
    if (subject.path === null) return 'POSSIBLE';
    return hitsPath(selector.pattern, subject.path) ? 'MATCH' : 'NONE';
  }
  return selector.kind === 'path'
    ? 'NONE'
    : commandMatch(subject.argv, selector.words, selector.kind === 'argv');
}

function subjects(call: ToolRuleCall, analyze: boolean) {
  const values: Subject[] = [{ kind: 'direct', call }];
  let bash: BashInspection | undefined;
  if (analyze && call.name === 'workspace.run') {
    const { argv, cwdRelative } = call.arguments as { argv: string[]; cwdRelative?: string };
    if (argv) bash = inspectBash(argv, cwdRelative);
    if (bash) {
      for (const argv of bash.commands) values.push({ kind: 'command', argv });
      for (const path of bash.redirects) values.push({ kind: 'redirect', path });
      if (bash.opaque) values.push({ kind: 'opaque' });
    }
  }
  return { values, bash };
}

export function matchesToolRule(rule: ToolRule, call: ToolRuleCall): boolean {
  return (
    rule.tool === call.name &&
    subjects(call, !!rule.selector).values.some((subject) => {
      const match = matchSubject(rule, subject);
      return match === 'MATCH' || (match === 'POSSIBLE' && rule.action !== 'ALLOW');
    })
  );
}

interface RuleMatch {
  layer: ToolRuleLayer;
  uncertain: boolean;
}

export function assessToolRules(view: ToolRuleView, call: ToolRuleCall) {
  const relevant = view.layers.map((layer) => ({
    layer,
    rules: layer.rules.filter((rule) => rule.tool === call.name),
  }));
  const { values, bash } = subjects(
    call,
    relevant.some(({ rules }) => rules.some((rule) => rule.selector)),
  );
  let observed = false;
  let deny: RuleMatch | undefined;
  let ask: RuleMatch | undefined;
  for (const { layer, rules } of relevant) {
    for (const subject of values) {
      let askForSubject: RuleMatch | undefined;
      for (const rule of rules) {
        const match = matchSubject(rule, subject);
        if (match === 'NONE' || (match === 'POSSIBLE' && rule.action === 'ALLOW')) continue;
        observed = true;
        const matchInfo = { layer, uncertain: match === 'POSSIBLE' };
        if (rule.action === 'DENY') {
          if (deny?.layer !== layer || !matchInfo.uncertain) deny = matchInfo;
        } else if (rule.action === 'ASK') askForSubject = matchInfo;
        else if (rule.action === 'ALLOW') askForSubject = undefined;
      }
      if (askForSubject) ask = askForSubject;
    }
  }
  return { deny, ask, observed, bash };
}

export function findToolVeto(view: ToolRuleView, call: ToolRuleCall) {
  return assessToolRules(view, call).deny?.layer;
}

export function findToolAsk(view: ToolRuleView, call: ToolRuleCall) {
  return assessToolRules(view, call).ask?.layer;
}
