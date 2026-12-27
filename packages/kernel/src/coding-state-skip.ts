import { sliceCounter, summedEnd } from './coding-cumulative.js';
import type ts from 'typescript';
import {
  fieldName,
  flow,
  literalTruth,
  progressStatements,
  stateWrite,
  unwrap,
} from './coding-state-flow.js';
import type { snapshotGuard } from './coding-state-flow.js';

type Compiler = typeof ts;
type Line = (node: ts.Node) => number;

function assignment(t: Compiler, statement: ts.Statement) {
  const write = stateWrite(t, statement);
  if (
    !write ||
    !t.isBinaryExpression(write.expr) ||
    write.expr.operatorToken.kind !== t.SyntaxKind.EqualsToken
  )
    return;
  const field = fieldName(t, write.left);
  if (field) return { field, value: unwrap(t, write.expr.right) };
}

// Only direct initializers with no second write or accessor establish a
// common origin. An arbitrary constructor can return an unrelated object.
function initializers(t: Compiler, cls: ts.ClassDeclaration, body: ts.Block) {
  const seen = new Set<string>();
  for (const m of cls.members)
    if ((t.isGetAccessor(m) || t.isSetAccessor(m)) && !t.isComputedPropertyName(m.name))
      seen.add(m.name.text);
  const fields = [];
  for (const s of body.statements) {
    // A constructor can derive a shared input once before creating either
    // field. Never skip a declaration between two initializers.
    if (
      !fields.length &&
      t.isVariableStatement(s) &&
      s.declarationList.flags & t.NodeFlags.Const &&
      s.declarationList.declarations.every((d) => t.isIdentifier(d.name) && d.initializer)
    )
      continue;
    const field = assignment(t, s);
    if (!field || seen.has(field.field)) return;
    seen.add(field.field);
    fields.push(field);
  }
  return fields;
}

// A shared initial value alone does not indicate progress. Require the
// consumer to publish its own field and to pass the same input to its peer.
export function sharedState(
  t: Compiler,
  cls: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  hidden: ReadonlySet<string>,
) {
  const paired = new Map<string, string>();
  const ctor = cls.members.find(t.isConstructorDeclaration)?.body;
  if (!ctor) return paired;
  const published = new Set<string>();
  for (const m of cls.members) {
    if (
      !t.isMethodDeclaration(m) ||
      !t.isIdentifier(m.name) ||
      hidden.has(m.name.text) ||
      m.modifiers?.some(
        (v) =>
          v.kind === t.SyntaxKind.StaticKeyword ||
          v.kind === t.SyntaxKind.PrivateKeyword ||
          v.kind === t.SyntaxKind.ProtectedKeyword,
      )
    )
      continue;
    const ret = m.body?.statements[0];
    if (!ret || !t.isReturnStatement(ret) || !ret.expression) continue;
    const publish = (expr: ts.Expression) => {
      const key = fieldName(t, unwrap(t, expr));
      if (key) published.add(key);
    };
    const expr = unwrap(t, ret.expression);
    if (t.isObjectLiteralExpression(expr)) {
      // Walk from right to left. A later spread, computed key or override
      // can replace a value before it ever leaves the method.
      const covered = new Set<string>();
      for (let i = expr.properties.length - 1; i >= 0; --i) {
        const p = expr.properties[i]!;
        if (!p.name || t.isComputedPropertyName(p.name)) break;
        const name = p.name.text;
        if (covered.has(name)) continue;
        covered.add(name);
        if (name !== '__proto__' && t.isPropertyAssignment(p)) publish(p.initializer);
      }
    } else publish(expr);
  }
  if (!published.size) return paired;
  const fields = initializers(t, cls, ctor);
  if (!fields) return paired;
  for (let i = 1; i < fields.length; ++i) {
    const a = fields[i - 1]!;
    const b = fields[i]!;
    if (!published.has(b.field) || !t.isNewExpression(a.value) || a.value.arguments?.length !== 1)
      continue;
    const input = unwrap(t, a.value.arguments[0]!);
    const base =
      t.isPropertyAccessExpression(input) && !input.questionDotToken ? input.expression : input;
    if (!t.isIdentifier(base) || input.getText() !== b.value.getText()) continue;
    const declarations = checker.getSymbolAtLocation(base)?.declarations;
    const binding = declarations?.[0];
    if (!binding || declarations?.length !== 1) continue;
    // initializers() permits only leading, initialized const declarations.
    if (
      (t.isParameter(binding) && binding.parent === ctor.parent && !binding.dotDotDotToken) ||
      (t.isVariableDeclaration(binding) && binding.parent.parent.parent === ctor)
    )
      paired.set(a.field, b.field);
  }
  return paired;
}

// The producer must both store its sole constructor parameter and write
// that same field, directly or through one direct, non-overridden method.
export function inputWriter(
  t: Compiler,
  cls: ts.ClassDeclaration,
  hidden: Set<string>,
  checker: ts.TypeChecker,
  line: Line,
  restores: ReturnType<typeof snapshotGuard>,
) {
  const ctor = cls.members.find(t.isConstructorDeclaration);
  const param = ctor?.parameters[0];
  if (
    !ctor?.body ||
    ctor.parameters.length !== 1 ||
    !param ||
    !t.isIdentifier(param.name) ||
    param.dotDotDotToken
  )
    return;
  const seed = initializers(t, cls, ctor.body)?.[0];
  if (!seed || !t.isIdentifier(seed.value) || seed.value.text !== param.name.text) return;
  const writes = new Set<string>();
  const counters = new Map<string, NonNullable<ReturnType<typeof sliceCounter>>>();
  for (const m of cls.members) {
    if (
      !t.isMethodDeclaration(m) ||
      !m.body ||
      !t.isIdentifier(m.name) ||
      hidden.has(m.name.text) ||
      m.asteriskToken ||
      m.modifiers?.some(
        (v) => v.kind === t.SyntaxKind.StaticKeyword || v.kind === t.SyntaxKind.AsyncKeyword,
      )
    )
      continue;
    let changed = false;
    let candidate: ts.Expression | false | undefined;
    for (const s of progressStatements(t, m.body.statements)) {
      if (t.isTryStatement(s)) {
        changed = false;
        break;
      }
      if (flow(t, s).exits) break;
      const w = stateWrite(t, s);
      if (w && fieldName(t, w.left) === seed.field) {
        changed = !restores(w);
        candidate = candidate === undefined ? w.expr : false;
      }
    }
    if (changed) {
      writes.add(m.name.text);
      const c = candidate && sliceCounter(t, checker, m, candidate);
      if (c) counters.set(m.name.text, c);
    }
  }
  if (!writes.size) return;
  function calls(body: ts.Block) {
    let found = false;
    flow(t, body, (expr) => {
      if (t.isCallExpression(expr) && !expr.questionDotToken) {
        const key = fieldName(t, expr.expression);
        if (key && writes.has(key)) found = true;
      }
      return undefined;
    });
    return found;
  }
  return (name: string, body: ts.Block) => {
    if (!writes.has(name) && !calls(body)) return;
    const cursor = !writes.has(name) && counters.size && summedEnd(t, checker, body, counters);
    return { field: seed.field, ...(cursor && { sumLine: line(cursor) }) };
  };
}

// Reject methods that can synchronize the field on another path. Count
// direct references once per body, independent of the number of loops.
export function skippedState(t: Compiler, body: ts.Block, checker: ts.TypeChecker, line: Line) {
  const counts = new Map<string, number>();
  function inspect(n: ts.Node): boolean {
    if (t.isCallExpression(n) && fieldName(t, unwrap(t, n.expression))) return true;
    if (t.isPropertyAccessExpression(n) || t.isElementAccessExpression(n)) {
      const key = fieldName(t, n);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return !!t.forEachChild(n, inspect);
  }
  if (inspect(body)) return;
  return (loop: ts.ForOfStatement, field?: string) => {
    const init = loop.initializer;
    if (
      !field ||
      counts.get(field) !== 1 ||
      !t.isBlock(loop.statement) ||
      !t.isVariableDeclarationList(init) ||
      !(init.flags & t.NodeFlags.Const) ||
      init.declarations.length !== 1
    )
      return;
    const decl = init.declarations[0]!;
    let skip: ts.ContinueStatement | undefined;
    for (const s of loop.statement.statements) {
      if (flow(t, s).exits) return;
      if (t.isIfStatement(s) && !s.elseStatement && literalTruth(t, s.expression) === undefined) {
        const arm = s.thenStatement;
        const only = t.isBlock(arm) ? arm.statements.length === 1 && arm.statements[0] : arm;
        if (only && t.isContinueStatement(only) && !only.label) skip = only;
      }
      if (!skip) continue;
      const w = assignment(t, s);
      if (w?.field !== field) continue;
      const name = t.isPropertyAccessExpression(w.value) ? w.value.expression : w.value;
      if (!t.isIdentifier(name)) return;
      const binding = checker.getSymbolAtLocation(name)?.valueDeclaration;
      if (
        binding === decl ||
        (binding &&
          t.isBindingElement(binding) &&
          binding.parent === decl.name &&
          !binding.initializer &&
          !binding.dotDotDotToken)
      )
        return { field, continueLine: line(skip), writeLine: line(s) };
    }
  };
}
