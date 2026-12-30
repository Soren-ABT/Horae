import { relativeSource } from './coding-module-paths.js';
import type ts from 'typescript';
import type { ObserveSource } from './coding-state-links.js';

// A plain .mjs containing only local declarations has no exports. Keep
// scripts with registration code and CommonJS interop out of this check.
function localDeclarations(t: typeof ts, source: ts.SourceFile) {
  const definition = (s: ts.Statement) =>
    t.isFunctionDeclaration(s) || t.isClassDeclaration(s) || t.isVariableStatement(s);
  const imported = (s: ts.Statement) =>
    t.isImportDeclaration(s) &&
    !!s.importClause &&
    !s.importClause.isTypeOnly &&
    (!!s.importClause.name || !!s.importClause.namedBindings);
  function interop(n: ts.Node): boolean {
    if (t.isIdentifier(n) && ['module', 'exports', 'require'].includes(n.text)) return true;
    return !!t.forEachChild(n, interop);
  }
  return (
    source.statements.some((s) => definition(s) || imported(s)) &&
    source.statements.every(
      (s) => definition(s) || t.isEmptyStatement(s) || t.isImportDeclaration(s),
    ) &&
    !interop(source)
  );
}

type Forward = { path: string; name: string; line: number; column: number };
type Declaration = {
  i: number;
  names: Set<string>;
  // A string identifies a local binding. An unknown binding still
  // shadows stars, but cannot establish the identity of an export.
  bindings: Map<string, string | Forward>;
  stars: Set<string | undefined>;
};

// A local list of explicit exports, with no package lookups, filesystem
// resolution, type-only declarations or CommonJS inference. An unresolved
// star is counterevidence, never an empty list of exports.
function explicitExports(
  t: typeof ts,
  source: ts.SourceFile,
  path: string,
  projectDirectory: boolean,
) {
  const names = new Set<string>();
  const bindings = new Map<string, string | Forward>();
  const imports = new Map<string, Forward>();
  const own = new Set<string>();
  const aliases: [string, string][] = [];
  const local = (name: string, exported: boolean) => {
    own.add(name);
    if (!exported) return;
    names.add(name);
    bindings.set(name, name);
  };
  const forward = (spec: ts.Expression | undefined, name: string, at: ts.Node) => {
    const target =
      spec && t.isStringLiteral(spec) && relativeSource(path, spec.text, projectDirectory);
    if (!target || !target.endsWith('.mjs')) return;
    const { line, character } = source.getLineAndCharacterOfPosition(at.getStart(source));
    return { path: target, name, line: line + 1, column: character + 1 };
  };
  const stars = new Set<string | undefined>();
  let declaration = false;
  // In a binding pattern only local names become exports. Ignore property
  // keys, computed expressions, default values and holes in array patterns.
  function add(name: ts.BindingName, exported: boolean) {
    if (t.isIdentifier(name)) local(name.text, exported);
    else for (const item of name.elements) if (t.isBindingElement(item)) add(item.name, exported);
  }
  for (const s of source.statements) {
    if (t.isImportDeclaration(s)) {
      const clause = s.importClause;
      if (!clause || clause.isTypeOnly || s.attributes) continue;
      if (clause.name) {
        const edge = forward(s.moduleSpecifier, 'default', clause.name);
        if (edge) imports.set(clause.name.text, edge);
      }
      if (clause.namedBindings && t.isNamedImports(clause.namedBindings))
        for (const item of clause.namedBindings.elements) {
          const id = item.propertyName ?? item.name;
          const edge = !item.isTypeOnly && forward(s.moduleSpecifier, id.text, id);
          if (edge) imports.set(item.name.text, edge);
        }
    } else if (t.isExportDeclaration(s)) {
      if (s.isTypeOnly) return;
      declaration = true;
      if (!s.exportClause) {
        const spec = s.moduleSpecifier;
        stars.add(
          spec && t.isStringLiteral(spec) && !s.attributes
            ? relativeSource(path, spec.text, projectDirectory)
            : undefined,
        );
        continue;
      }
      if (t.isNamespaceExport(s.exportClause)) {
        names.add(s.exportClause.name.text);
        continue;
      }
      if (!t.isNamedExports(s.exportClause)) return;
      for (const member of s.exportClause.elements) {
        if (member.isTypeOnly) return;
        names.add(member.name.text);
        const id = member.propertyName ?? member.name;
        if (!s.moduleSpecifier) aliases.push([id.text, member.name.text]);
        else if (!s.attributes) {
          const edge = forward(s.moduleSpecifier, id.text, id);
          if (edge) bindings.set(member.name.text, edge);
        }
      }
    } else if (t.isExportAssignment(s)) {
      if (s.isExportEquals) return;
      names.add('default');
      // Even "export default value" creates a separate default binding.
      bindings.set('default', '*default*');
    } else if (t.canHaveModifiers(s)) {
      const modifiers = t.getModifiers(s);
      const exported = !!modifiers?.some((m) => m.kind === t.SyntaxKind.ExportKeyword);
      if (t.isClassDeclaration(s) || t.isFunctionDeclaration(s)) {
        const primary = !!modifiers?.some((m) => m.kind === t.SyntaxKind.DefaultKeyword);
        if (primary) {
          names.add('default');
          bindings.set('default', s.name?.text ?? '*default*');
        }
        if (s.name) local(s.name.text, exported && !primary);
        else if (exported && !primary) return;
      } else if (t.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) add(d.name, exported);
      } else if (exported) return;
    }
  }
  // A local export list may precede its declaration. Never count imports,
  // nested declarations or property names as distinct module bindings.
  for (const [binding, exposed] of aliases) {
    const value = own.has(binding) ? binding : imports.get(binding);
    if (value) bindings.set(exposed, value);
  }
  if (declaration || names.size || localDeclarations(t, source)) return { names, bindings, stars };
}

type Site = { caller: number; i: number; line: number; column: number };
// Follow named links to their definition or to a star barrel. Pass the
// exact requested name, edge and edit history to the star resolver. A star
// may have several routes or a valid fallback through a cycle.
function traceBinding(
  files: ReadonlyMap<string, Declaration>,
  changed: ReadonlyMap<string, unknown>,
  path: string,
  name: string,
) {
  const seen = new Set<string>();
  let site: Site | undefined;
  let edited = false;
  while (seen.size < 64) {
    const record = files.get(path);
    if (!record) return;
    edited ||= changed.has(path);
    const key = JSON.stringify([path, name]);
    if (seen.has(key) && site)
      return { edited, issue: { ...site, kind: 'circular-export' as const } };
    seen.add(key);
    const value = record.bindings.get(name);
    if (!value) {
      if (site && !record.names.has(name)) {
        if (!record.stars.size || name === 'default')
          return { edited, issue: { ...site, kind: 'missing-export' as const } };
        return { edited, star: { path, name, site } };
      }
      return;
    }
    if (typeof value === 'string') return;
    const next = files.get(value.path);
    if (!next) return;
    site = { caller: record.i, i: next.i, line: value.line, column: value.column };
    path = value.path;
    name = value.name;
  }
}

function eligibleSource(selected: ReadonlySet<string>, visible: readonly string[]) {
  // A TypeScript source may resolve a .js specifier to a sibling .ts or
  // declaration file. A collision rules out a unique edge. Never substitute
  // another extension, assume a directory index or inspect a local project.
  const shadowed = new Set<string>();
  for (const path of visible) {
    const sibling = /^(.*?)(?:\.d)?\.([mc]?)tsx?$/i.exec(path);
    if (!sibling) continue;
    const base = (sibling[1] + '.' + sibling[2] + 'js').toLowerCase();
    shadowed.add(base);
    if (!sibling[2]) shadowed.add(base + 'x');
  }
  return (caller: string, target: string) =>
    selected.has(target) && !(/\.[cm]?tsx?$/i.test(caller) && shadowed.has(target.toLowerCase()));
}

// Resolve a *requested* name, not the union of all exports. Explicit
// bindings shadow stars, even when they forward under a different name.
// Visit a (path,name) again only if the second path passed through an edit.
// Equal leaf values have no bearing on whether the binding is the same.
function conflictingStars(
  files: ReadonlyMap<string, Declaration>,
  changed: ReadonlyMap<string, unknown>,
  root: string,
  requested: string,
  active: boolean,
) {
  const todo = [{ path: root, name: requested, active }];
  const seen = new Map<string, boolean>();
  const owners = new Set<string>();
  let touched = false;
  for (const step of todo) {
    const { path, name } = step;
    const edited = step.active || changed.has(path);
    const key = JSON.stringify([path, name]);
    if (seen.has(key) && (seen.get(key) || !edited)) continue;
    if (seen.size >= 64) return false;
    seen.set(key, edited);
    const item = files.get(path);
    if (!item) return false;
    const binding = item.bindings.get(name);
    if (typeof binding === 'string') {
      owners.add(JSON.stringify([path.normalize('NFC').toLowerCase(), binding]));
      touched ||= edited;
    } else if (binding) {
      todo.push({ path: binding.path, name: binding.name, active: edited });
    } else if (item.names.has(name)) return false;
    else if (name !== 'default') {
      for (const next of item.stars) {
        if (!next || todo.length >= 256) return false;
        todo.push({ path: next, name, active: edited });
      }
    }
  }
  return touched && owners.size > 1;
}

// Only connect unambiguous, selected workspace reads from the same head.
// Reuse each existing syntax pass, retaining just local names and coordinates.
export function moduleLinks(
  selected: ReadonlySet<string>,
  changed: ReadonlyMap<string, unknown>,
  visible: readonly string[],
  projectDirectory = false,
) {
  const eligible = eligibleSource(selected, visible);
  const sites = new Map<string, { caller: number; importLine: number }>();
  const declarations = new Map<string, Declaration>();
  const wanted: {
    target: string;
    caller: number;
    line: number;
    column: number;
    name: string;
    active: boolean;
  }[] = [];
  // Only prove absence. Every star must terminate inside this bounded set
  // of verified .mjs reads. A cycle adds no names beyond its declarations.
  function starGraph(target: string) {
    const paths = new Set([target]);
    const names: Set<string>[] = [];
    let edited = false;
    for (const path of paths) {
      const record = declarations.get(path);
      if (!record || !selected.has(path)) return;
      names.push(record.names);
      edited ||= changed.has(path);
      for (const edge of record.stars) {
        if (!edge || !declarations.has(edge)) return;
        paths.add(edge);
      }
    }
    return { names, edited };
  }
  function file(caller: number, path: string, next: ObserveSource): ObserveSource {
    return (t, source, checker) => {
      next(t, source, checker);
      if (path.endsWith('.mjs')) {
        const exports = explicitExports(t, source, path, projectDirectory);
        if (exports) declarations.set(path, { i: caller, ...exports });
      }
      for (const s of source.statements) {
        if (
          (!t.isImportDeclaration(s) && !t.isExportDeclaration(s)) ||
          !s.moduleSpecifier ||
          !t.isStringLiteral(s.moduleSpecifier)
        )
          continue;
        // A named forwarding declaration also requests a binding from its
        // direct source. A star does not itself request a particular name.
        const forwarding = t.isExportDeclaration(s);
        if (
          forwarding
            ? s.isTypeOnly || !s.exportClause || !t.isNamedExports(s.exportClause)
            : s.importClause?.isTypeOnly
        )
          continue;
        const direct = !forwarding && s.importClause?.name;
        const named = forwarding ? s.exportClause : s.importClause?.namedBindings;
        const bindings =
          named && (t.isNamedImports(named) || t.isNamedExports(named)) ? named.elements : [];
        if (!direct && bindings.length && bindings.every((m) => m.isTypeOnly)) continue;
        const target = relativeSource(path, s.moduleSpecifier.text, projectDirectory);
        if (!target || !eligible(path, target)) continue;
        // A forwarding declaration must not evict a previously selected
        // companion from the bounded review pass.
        if (!forwarding && changed.has(path) && !sites.has(target)) {
          const importLine = source.getLineAndCharacterOfPosition(s.getStart(source)).line + 1;
          sites.set(target, { caller, importLine });
        }
        if (!path.endsWith('.mjs') || !target.endsWith('.mjs') || s.attributes) continue;
        const active = changed.has(path) || changed.has(target);
        const check = (name: string, at: ts.Node) => {
          const { line, character } = source.getLineAndCharacterOfPosition(at.getStart(source));
          wanted.push({ target, caller, line: line + 1, column: character + 1, name, active });
        };
        if (direct) check('default', direct);
        for (const m of bindings) {
          const id = m.propertyName ?? m.name;
          if (!m.isTypeOnly) check(id.text, id);
        }
      }
    };
  }
  return {
    file,
    eligible,
    sites,
    missing(includeStars = true) {
      const graphs = new Map<string, ReturnType<typeof starGraph>>();
      let indirect, conflict, forwarded;
      const star = (path: string, name: string, site: Site, active: boolean) => {
        if (!graphs.has(path)) graphs.set(path, starGraph(path));
        const graph = graphs.get(path);
        if (!graph) return;
        if (graph.names.every((set) => !set.has(name))) {
          if (active || graph.edited) return { ...site, kind: 'missing-export' as const };
        } else if (conflictingStars(declarations, changed, path, name, active))
          return { ...site, kind: 'conflicting-star-exports' as const };
      };
      for (const { target, caller, line, column, name, active } of wanted) {
        const record = declarations.get(target);
        if (!record) continue;
        if (record.names.has(name)) {
          if (includeStars && !forwarded && typeof record.bindings.get(name) === 'object') {
            const trace = traceBinding(declarations, changed, target, name);
            if (trace?.issue && (active || trace.edited)) forwarded = trace.issue;
            if (trace?.star) {
              const { path, name: exposed, site } = trace.star;
              forwarded = star(path, exposed, site, active || trace.edited);
            }
          }
          continue;
        }
        const hint = { kind: 'missing-export' as const, i: record.i, caller, line, column };
        if (!record.stars.size || name === 'default') {
          if (active) return hint;
          continue;
        }
        if (!includeStars || indirect) continue;
        const problem = star(target, name, hint, active);
        if (problem?.kind === 'missing-export') indirect = problem;
        else conflict ??= problem;
      }
      return indirect ?? conflict ?? forwarded;
    },
  };
}
