import { relativeSource } from './coding-module-paths.js';
import type ts from 'typescript';
import { inputWriter, sharedState, skippedState } from './coding-state-skip.js';
import {
  fieldName,
  flow,
  literalIterations,
  localFailures,
  progressStatements,
  snapshotGuard,
  stateWrite,
  unwrap,
} from './coding-state-flow.js';

type Compiler = typeof ts;
export type ObserveSource = (t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) => void;
type Location = { i: number; changed: boolean };
type Write = Location & {
  writeLine: number;
  input: { field: string; sumLine?: number } | undefined;
};
type Definition = Location & { classLine: number; members: Set<string> };
type Owner = { definition?: Definition | null; writes: Map<string, Write | null> };
type OwnerFor = (path: string, name: string) => Owner;
type ImportedOwner = (specifier: string, name: string) => Owner | undefined;
type Guard = Location & { owner: Owner; method: string; callLine: number };
type Use = Guard & {
  failureLine: number;
  skip: { field: string; continueLine: number; writeLine: number } | undefined;
};

// Only bind a relative import actually used as the constructor. This is
// string matching against the selected source paths, never module resolution.
function imported(
  t: Compiler,
  checker: ts.TypeChecker,
  expr: ts.Expression,
  ownerFor: ImportedOwner,
) {
  if (!t.isNewExpression(expr) || !t.isIdentifier(expr.expression)) return;
  const declarations = checker.getSymbolAtLocation(expr.expression)?.declarations;
  const spec = declarations?.[0];
  if (!spec || declarations?.length !== 1) return;
  const named = t.isImportSpecifier(spec) && !spec.isTypeOnly ? spec : undefined;
  const clause = named?.parent.parent ?? (t.isImportClause(spec) ? spec : undefined);
  if (!clause || clause.isTypeOnly) return;
  const statement = clause.parent;
  if (
    !t.isImportDeclaration(statement) ||
    statement.attributes ||
    !t.isStringLiteral(statement.moduleSpecifier)
  )
    return;
  return ownerFor(
    statement.moduleSpecifier.text,
    named ? (named.propertyName ?? named.name).text : 'default',
  );
}

function isAssignment(t: Compiler, n: ts.Node): n is ts.BinaryExpression {
  return (
    t.isBinaryExpression(n) &&
    n.operatorToken.kind >= t.SyntaxKind.FirstAssignment &&
    n.operatorToken.kind <= t.SyntaxKind.LastAssignment
  );
}

function assignment(t: Compiler, statement: ts.Statement) {
  if (!t.isExpressionStatement(statement)) return;
  const e = statement.expression;
  if (
    isAssignment(t, e) &&
    t.isPropertyAccessExpression(e.left) &&
    e.left.expression.kind === t.SyntaxKind.ThisKeyword
  )
    return e;
}

// A different object may be installed by another method, conditional
// initialization or a setter. Only track a single direct constructor binding.
function instanceFields(
  t: Compiler,
  cls: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  ownerFor: ImportedOwner,
) {
  const fields = new Map<string, Owner | undefined>();
  const ctor = cls.members.find(t.isConstructorDeclaration);
  if (ctor?.parameters.some((p) => p.modifiers?.length)) return fields;
  const constructorBody = ctor?.body;
  const declared = new Set<string>();
  for (const m of cls.members) {
    if (
      !t.isPropertyDeclaration(m) ||
      t.isComputedPropertyName(m.name) ||
      m.modifiers?.some((v) => v.kind === t.SyntaxKind.StaticKeyword)
    )
      continue;
    // A second declaration can erase the initialized field. A plain typed
    // declaration alone still permits one direct constructor assignment.
    const name = m.name.text;
    if (declared.has(name)) fields.set(name, undefined);
    else if (m.initializer) fields.set(name, imported(t, checker, m.initializer, ownerFor));
    declared.add(name);
  }
  if (!constructorBody && !fields.size) return fields;
  let ambiguous = false;
  function visit(n: ts.Node) {
    if (t.isClassLike(n)) return;
    if (n.kind === t.SyntaxKind.ThisKeyword) {
      const ref = n.parent;
      if (t.isElementAccessExpression(ref) && ref.expression === n) {
        if (t.isStringLiteral(ref.argumentExpression))
          fields.set(ref.argumentExpression.text, undefined);
        else ambiguous = true;
      } else if (t.isPropertyAccessExpression(ref) && ref.expression === n) {
        const name = ref.name.text;
        const p = ref.parent;
        // Allow calls and plain member reads (including snapshots for
        // rollback). Destructuring, loop targets, aliases and writes to the
        // method itself can change the binding.
        if (t.isPropertyAccessExpression(p) && p.expression === ref) {
          const use = p.parent;
          if (
            t.isCallExpression(use) ||
            t.isVariableDeclaration(use) ||
            t.isReturnStatement(use) ||
            (t.isBinaryExpression(use) && (!isAssignment(t, use) || use.right === p))
          )
            return;
        }
        const direct =
          !fields.has(name) &&
          isAssignment(t, p) &&
          p.left === ref &&
          p.operatorToken.kind === t.SyntaxKind.EqualsToken &&
          t.isExpressionStatement(p.parent) &&
          p.parent.parent === constructorBody;
        fields.set(name, direct ? imported(t, checker, p.right, ownerFor) : undefined);
      } else if (!t.isReturnStatement(ref)) ambiguous = true;
    }
    t.forEachChild(n, visit);
  }
  t.forEachChild(cls, visit);
  if (ambiguous) fields.clear();
  for (const member of cls.members) {
    if (!t.isSetAccessor(member) && !t.isGetAccessor(member)) continue;
    if (t.isComputedPropertyName(member.name)) fields.clear();
    else fields.delete(member.name.text);
  }
  for (const [key, value] of fields) if (!value) fields.delete(key);
  return fields;
}

// Missing members are a weaker signal than observed writes. Only compare a
// plain exported class with a direct guard at method entry. A computed name,
// prototype patch, decorator or constructor replacement makes absence unclear.
function staticModule(t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) {
  const names = new Set<string>();
  let defaults = 0;
  for (const cls of source.statements) {
    if (
      t.isExportAssignment(cls) ||
      (t.canHaveModifiers(cls) &&
        t.getModifiers(cls)?.some((m) => m.kind === t.SyntaxKind.DefaultKeyword)) ||
      (t.isExportDeclaration(cls) &&
        cls.exportClause &&
        t.isNamedExports(cls.exportClause) &&
        cls.exportClause.elements.some((e) => e.name.text === 'default'))
    )
      if (++defaults > 1) return false;
    if (!t.isClassDeclaration(cls) || !cls.name) continue;
    if (names.has(cls.name.text)) return false;
    names.add(cls.name.text);
  }
  function dynamic(n: ts.Node): boolean {
    // An exported class binding can itself be reassigned or handed to
    // another function for modification. Do not follow such escapes.
    if (
      t.isIdentifier(n) &&
      names.has(n.text) &&
      !(t.isClassDeclaration(n.parent) && n.parent.name === n) &&
      !(t.isNewExpression(n.parent) && n.parent.expression === n) &&
      !t.isTypeNode(n.parent) &&
      (t.isShorthandPropertyAssignment(n.parent) ||
        checker.getSymbolAtLocation(n)?.declarations?.some(t.isClassDeclaration))
    )
      return true;
    return (
      t.isDecorator(n) ||
      t.isComputedPropertyName(n) ||
      t.isClassStaticBlockDeclaration(n) ||
      ((t.isIdentifier(n) || t.isStringLiteral(n)) && n.text === 'prototype') ||
      !!t.forEachChild(n, dynamic)
    );
  }
  return !dynamic(source);
}

// An own property or a second declaration may hide the prototype method.
// A constructor returning an object can replace the whole instance.
function methodVisibility(t: Compiler, cls: ts.ClassDeclaration) {
  const members = new Set<string>();
  const hidden = new Set<string>();
  let stable = true;
  for (const m of cls.members) {
    if (
      t.canHaveModifiers(m) &&
      t.getModifiers(m)?.some((v) => v.kind === t.SyntaxKind.StaticKeyword)
    )
      continue;
    if (t.isConstructorDeclaration(m)) {
      if (
        !m.body ||
        m.parameters.some((p) => p.modifiers?.length) ||
        m.body.statements.some((s) => !assignment(t, s))
      )
        stable = false;
    } else if (m.name && !t.isComputedPropertyName(m.name)) {
      if (members.has(m.name.text)) hidden.add(m.name.text);
      members.add(m.name.text);
    }
  }
  function visit(n: ts.Node) {
    if (t.isClassLike(n)) return;
    if (n.kind === t.SyntaxKind.ThisKeyword) {
      const p = n.parent;
      if (!t.isPropertyAccessExpression(p)) {
        stable = false;
        if (t.isElementAccessExpression(p) && t.isStringLiteralLike(p.argumentExpression))
          hidden.add(p.argumentExpression.text);
      } else {
        // A member installed outside the constructor also rules out absence.
        members.add(p.name.text);
        if (!(t.isCallExpression(p.parent) && p.parent.expression === p)) hidden.add(p.name.text);
      }
    }
    t.forEachChild(n, visit);
  }
  for (const member of cls.members) {
    if (
      t.canHaveModifiers(member) &&
      t.getModifiers(member)?.some((m) => m.kind === t.SyntaxKind.StaticKeyword)
    )
      continue;
    visit(member);
  }
  return { members, hidden, stable };
}

// Only accept simple length reads. A binding being const does not prevent
// its array being emptied, passed elsewhere or consumed before the loop.
function lengthRead(t: Compiler, n: ts.Identifier) {
  const ref = n.parent;
  if (!t.isPropertyAccessExpression(ref) || ref.expression !== n || ref.name.text !== 'length')
    return false;
  const p = ref.parent;
  return (
    (t.isCallExpression(p) && p.expression !== ref) ||
    (t.isVariableDeclaration(p) && p.initializer === ref) ||
    (t.isIfStatement(p) && p.expression === ref) ||
    (t.isPrefixUnaryExpression(p) && p.operator === t.SyntaxKind.ExclamationToken) ||
    (t.isBinaryExpression(p) && (!isAssignment(t, p) || p.right === ref))
  );
}

// Index each statement once. An intervening reference to the same owner
// might restore its state. A different local with the same name is harmless.
function iteratorHistory(t: Compiler, checker: ts.TypeChecker, body: ts.Block) {
  const aliases = new Map<string, ts.VariableDeclaration>();
  const touched = new Map<string, number>();
  function touch(n: ts.Node) {
    if (t.isPropertyAccessExpression(n) && n.expression.kind === t.SyntaxKind.ThisKeyword)
      touched.set(n.name.text, n.end);
    if (
      t.isVariableDeclaration(n) &&
      t.isIdentifier(n.name) &&
      t.isVariableDeclarationList(n.parent) &&
      n.parent.flags & t.NodeFlags.Const &&
      n.parent.parent.parent === body &&
      n.initializer &&
      instanceCall(t, n.initializer)
    )
      aliases.set(n.name.text, n);
    if (t.isIdentifier(n)) {
      const def = aliases.get(n.text);
      if (def && def.name !== n && !lengthRead(t, n)) {
        const sym = t.isShorthandPropertyAssignment(n.parent)
          ? checker.getShorthandAssignmentValueSymbol(n.parent)
          : checker.getSymbolAtLocation(n);
        if (sym?.valueDeclaration === def) aliases.delete(n.text);
      }
    }
    t.forEachChild(n, touch);
  }
  return (statement: ts.Statement) => {
    let value =
      t.isForOfStatement(statement) && !statement.awaitModifier ? statement.expression : undefined;
    if (value && t.isIdentifier(value)) {
      const def = aliases.get(value.text);
      value =
        def && checker.getSymbolAtLocation(value)?.valueDeclaration === def
          ? def.initializer
          : undefined;
    }
    const call = value && instanceCall(t, value);
    const last = call && touched.get(call.field);
    touch(statement);
    if (call && (!last || last <= call.call.end)) return call;
  };
}

function instanceCall(t: Compiler, value: ts.Expression) {
  if (!t.isCallExpression(value) || value.questionDotToken) return;
  const method = value.expression;
  if (!t.isPropertyAccessExpression(method) || method.questionDotToken) return;
  const receiver = method.expression;
  if (
    t.isPropertyAccessExpression(receiver) &&
    !receiver.questionDotToken &&
    receiver.expression.kind === t.SyntaxKind.ThisKeyword
  )
    return { field: receiver.name.text, method: method.name.text, call: value };
}

function failureAfterCall(
  t: Compiler,
  loop: ts.ForOfStatement,
  field: string,
  local: ReturnType<typeof localFailures>,
) {
  // A rollback may be hidden behind another operation on the same object.
  function guarded(n: ts.Node): boolean {
    if (t.isFunctionLike(n) || t.isClassLike(n)) return false;
    return (
      t.isTryStatement(n) ||
      t.isWithStatement(n) ||
      (t.isPropertyAccessExpression(n) &&
        n.expression.kind === t.SyntaxKind.ThisKeyword &&
        n.name.text === field) ||
      !!t.forEachChild(n, guarded)
    );
  }
  if (guarded(loop.statement)) return;
  return flow(t, loop.statement).failure ?? flow(t, loop.statement, local).failure;
}

// Only follow an immediately preceding, single const initializer. Even an
// empty array can grow via a later declarator in the same statement.
function emptyReturn(t: Compiler, checker: ts.TypeChecker, s: ts.ReturnStatement) {
  if (!s.expression) return true;
  const value = unwrap(t, s.expression);
  if (literalIterations(t, value) === 0) return true;
  if (!t.isIdentifier(value)) return false;
  const d = checker.getSymbolAtLocation(value)?.valueDeclaration;
  return !!(
    d &&
    t.isVariableDeclaration(d) &&
    t.isIdentifier(d.name) &&
    d.initializer &&
    t.isVariableDeclarationList(d.parent) &&
    d.parent.flags & t.NodeFlags.Const &&
    d.parent.declarations.length === 1 &&
    d.parent.parent.parent === s.parent &&
    d.parent.parent.end === s.pos &&
    literalIterations(t, d.initializer) === 0
  );
}

// Prefer an unconditional assignment. An if/else is evidence only when
// both arms reach a write to the same member, never just one arm.
function writer(
  t: Compiler,
  checker: ts.TypeChecker,
  restores: ReturnType<typeof snapshotGuard>,
  body: ts.Block,
) {
  function slot(child: ts.Statement) {
    const write = stateWrite(t, child);
    if (write) return fieldName(t, write.left);
  }
  function arm(s: ts.Statement) {
    if (flow(t, s).exits) return;
    for (const child of progressStatements(t, t.isBlock(s) ? s.statements : [s])) {
      const field = slot(child);
      if (field !== undefined) return { field, child };
    }
  }
  function restored(n: ts.Node): boolean {
    if (t.isClassLike(n) || t.isFunctionLike(n)) return false;
    const write = stateWrite(t, n);
    return !!(write && restores(write)) || !!t.forEachChild(n, restored);
  }
  if (restored(body)) return;
  let direct: ts.Statement | undefined;
  let branch: ts.Statement | undefined;
  for (const s of progressStatements(t, body.statements)) {
    if (t.isReturnStatement(s)) {
      if (emptyReturn(t, checker, s)) return;
      return direct ?? branch;
    }
    if (flow(t, s).exits) return;
    if (slot(s) !== undefined) direct ??= s;
    if (!branch && t.isIfStatement(s) && s.elseStatement) {
      const left = arm(s.thenStatement);
      const right = arm(s.elseStatement);
      if (left && left.field === right?.field) branch = left.child;
    }
  }
}

// Join only after both modules have been observed, in either order.
function firstStatePair(uses: readonly Use[]) {
  for (const use of uses) {
    const write = use.owner.writes.get(use.method);
    if (!write || !(use.changed || write.changed)) continue;
    const skip = use.skip;
    return {
      i: write.i,
      writeLine: write.writeLine,
      caller: use.i,
      callLine: use.callLine,
      failureLine: use.failureLine,
      ...(skip &&
        skip.field === write.input?.field && {
          ...(write.input.sumLine && { sumLine: write.input.sumLine }),
          skippedUpdate: { continueLine: skip.continueLine, writeLine: skip.writeLine },
        }),
    };
  }
}

/** Keep names and source text local. Emit at most one pair of numeric
 * positions, never an assertion that partial progress violates the contract. */
export function stateLinks(
  eligible?: (caller: string, target: string) => boolean,
  projectDirectory = false,
) {
  // Share one entry per class. Repeating a long path and class name in
  // every method key can otherwise amplify a small input into megabytes.
  const files = new Map<string, Map<string, Owner>>();
  const ownerFor: OwnerFor = (path, name) => {
    const classes = files.get(path) ?? new Map<string, Owner>();
    files.set(path, classes);
    const owner = classes.get(name) ?? { writes: new Map<string, Write | null>() };
    classes.set(name, owner);
    return owner;
  };
  const uses: Use[] = [];
  const guards: Guard[] = [];
  const file =
    (i: number, path: string, changed: boolean): ObserveSource =>
    (t, source, checker) => {
      const line = (node: ts.Node) =>
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (!staticModule(t, source, checker)) return;
      const plain = source.statements.every(
        (s) => t.isClassDeclaration(s) || t.isImportDeclaration(s),
      );
      const local = localFailures(t, source, checker);
      const restores = snapshotGuard(t, source, checker);
      for (const cls of source.statements) {
        if (!t.isClassDeclaration(cls) || cls.heritageClauses) continue;
        const name = cls.modifiers?.some((m) => m.kind === t.SyntaxKind.DefaultKeyword)
          ? 'default'
          : cls.name?.text;
        if (!name) continue;
        const fields = instanceFields(t, cls, checker, (specifier, name) => {
          const target = relativeSource(path, specifier, projectDirectory);
          return !target || (eligible && !eligible(path, target))
            ? undefined
            : ownerFor(target, name);
        });
        const owner = ownerFor(path, name);
        const exported = cls.modifiers?.some((m) => m.kind === t.SyntaxKind.ExportKeyword);
        const visibility = methodVisibility(t, cls);
        const hidden = exported && visibility.stable && visibility.hidden;
        const paired = fields.size ? sharedState(t, cls, checker, visibility.hidden) : undefined;
        const advances = hidden ? inputWriter(t, cls, hidden, checker, line, restores) : undefined;
        if (plain && hidden) {
          owner.definition =
            owner.definition === undefined
              ? { i, changed, classLine: line(cls), members: visibility.members }
              : null;
        }
        for (const method of cls.members) {
          if (
            !t.isMethodDeclaration(method) ||
            !method.body ||
            !t.isIdentifier(method.name) ||
            visibility.hidden.has(method.name.text) ||
            method.asteriskToken ||
            method.modifiers?.some(
              (m) => m.kind === t.SyntaxKind.StaticKeyword || m.kind === t.SyntaxKind.AsyncKeyword,
            )
          )
            continue;
          const body = method.body;
          if (body.statements.some((s) => t.isTryStatement(s) || t.isWithStatement(s))) continue;
          const first = body.statements[0];
          if (plain && fields.size && first && t.isIfStatement(first)) {
            const call = instanceCall(t, first.expression);
            const target = call && fields.get(call.field);
            if (target && call && !Object.hasOwn(Object.prototype, call.method))
              guards.push({
                i,
                changed,
                owner: target,
                method: call.method,
                callLine: line(call.call),
              });
          }
          const name = method.name.text;
          if (hidden) {
            const statement = writer(t, checker, restores, body);
            if (statement)
              owner.writes.set(name, {
                i,
                changed,
                writeLine: line(statement),
                input: advances?.(name, body),
              });
          }
          if (!fields.size) continue;
          const skipped = paired?.size ? skippedState(t, body, checker, line) : undefined;
          const iterator = iteratorHistory(t, checker, body);
          for (const statement of body.statements) {
            if (flow(t, statement).exits) break;
            const call = iterator(statement);
            if (!call || !t.isForOfStatement(statement)) continue;
            const target = fields.get(call.field);
            if (!target) continue;
            const failure = failureAfterCall(t, statement, call.field, local);
            if (failure)
              uses.push({
                i,
                changed,
                owner: target,
                method: call.method,
                callLine: line(call.call),
                failureLine: line(failure),
                skip: skipped?.(statement, paired?.get(call.field)),
              });
          }
        }
      }
    };
  return {
    file,
    missing() {
      for (const guard of guards) {
        const cls = guard.owner.definition;
        if (cls && (cls.changed || guard.changed) && !cls.members.has(guard.method))
          return { i: cls.i, classLine: cls.classLine, caller: guard.i, callLine: guard.callLine };
      }
    },
    first: () => firstStatePair(uses),
  };
}
