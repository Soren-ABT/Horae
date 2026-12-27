import { relativeSource } from './coding-module-paths.js';
import type ts from 'typescript';
import type { ObserveSource } from './coding-state-links.js';

// A plain .mjs containing only local declarations has no exports. Keep
// scripts with registration code and CommonJS interop out of this check.
function localDeclarations(t: typeof ts, source: ts.SourceFile) {
  const definition = (s: ts.Statement) =>
    t.isFunctionDeclaration(s) || t.isClassDeclaration(s) || t.isVariableStatement(s);
  function interop(n: ts.Node): boolean {
    if (t.isIdentifier(n) && ['module', 'exports', 'require'].includes(n.text)) return true;
    return !!t.forEachChild(n, interop);
  }
  return (
    source.statements.some(definition) &&
    source.statements.every(
      (s) => definition(s) || t.isEmptyStatement(s) || t.isImportDeclaration(s),
    ) &&
    !interop(source)
  );
}

// A local list of explicit exports, with no package lookups, filesystem
// resolution, type-only declarations, CommonJS inference or star expansion.
function explicitExports(t: typeof ts, source: ts.SourceFile) {
  const names = new Set<string>();
  let star = false,
    declaration = false;
  // In a binding pattern only local names become exports. Ignore property
  // keys, computed expressions, default values and holes in array patterns.
  function add(name: ts.BindingName) {
    if (t.isIdentifier(name)) names.add(name.text);
    else for (const item of name.elements) if (t.isBindingElement(item)) add(item.name);
  }
  for (const s of source.statements) {
    if (t.isExportDeclaration(s)) {
      if (s.isTypeOnly) return;
      declaration = true;
      if (!s.exportClause) {
        // export * never forwards default. Other names remain unknown.
        star = true;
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
      }
    } else if (t.isExportAssignment(s)) {
      if (s.isExportEquals) return;
      names.add('default');
    } else if (t.canHaveModifiers(s)) {
      const modifiers = t.getModifiers(s);
      if (!modifiers?.some((m) => m.kind === t.SyntaxKind.ExportKeyword)) continue;
      if (t.isClassDeclaration(s) || t.isFunctionDeclaration(s)) {
        if (modifiers.some((m) => m.kind === t.SyntaxKind.DefaultKeyword)) names.add('default');
        else if (s.name) names.add(s.name.text);
        else return;
      } else if (t.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) add(d.name);
      } else return;
    }
  }
  if (declaration || names.size || localDeclarations(t, source)) return { names, star };
}

// Only connect unambiguous, selected workspace reads from the same head.
// Reuse each existing syntax pass, retaining just local names and coordinates.
export function moduleLinks(
  selected: ReadonlySet<string>,
  changed: ReadonlyMap<string, unknown>,
  visible: readonly string[],
  projectDirectory = false,
) {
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
  const eligible = (caller: string, target: string) =>
    selected.has(target) && !(/\.[cm]?tsx?$/i.test(caller) && shadowed.has(target.toLowerCase()));
  const sites = new Map<string, { caller: number; importLine: number }>();
  const declarations = new Map<string, { i: number; names: Set<string>; star: boolean }>();
  const wanted: { target: string; caller: number; line: number; column: number; name: string }[] =
    [];
  function file(caller: number, path: string, next: ObserveSource): ObserveSource {
    return (t, source, checker) => {
      next(t, source, checker);
      if (path.endsWith('.mjs')) {
        const exports = explicitExports(t, source);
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
        // direct source. Never expand stars, infer transitive names or follow
        // a type-only edge.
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
        if (!target || !eligible(path, target) || !(changed.has(path) || changed.has(target)))
          continue;
        // A forwarding declaration must not evict a previously selected
        // companion from the bounded review pass.
        if (!forwarding && changed.has(path) && !sites.has(target)) {
          const importLine = source.getLineAndCharacterOfPosition(s.getStart(source)).line + 1;
          sites.set(target, { caller, importLine });
        }
        if (!path.endsWith('.mjs') || !target.endsWith('.mjs') || s.attributes) continue;
        const check = (name: string, at: ts.Node) => {
          const { line, character } = source.getLineAndCharacterOfPosition(at.getStart(source));
          wanted.push({ target, caller, line: line + 1, column: character + 1, name });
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
    missing() {
      for (const { target, caller, line, column, name } of wanted) {
        const record = declarations.get(target);
        if (record && (!record.star || name === 'default') && !record.names.has(name))
          return { kind: 'missing-export' as const, i: record.i, caller, line, column };
      }
    },
  };
}
