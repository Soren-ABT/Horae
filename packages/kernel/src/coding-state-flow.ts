import type ts from 'typescript';

type Compiler = typeof ts;

export function unwrap(t: Compiler, expr: ts.Expression) {
  while (t.isParenthesizedExpression(expr)) expr = expr.expression;
  return expr;
}

// Only fold literals with no effects. Do not evaluate arbitrary source,
// resolve global identifiers or ask the checker for inferred runtime values.
export function literalTruth(t: Compiler, expr: ts.Expression): boolean | undefined {
  const value = unwrap(t, expr);
  const k = t.SyntaxKind;
  if (value.kind === k.TrueKeyword) return true;
  if (value.kind === k.FalseKeyword || value.kind === k.NullKeyword) return false;
  if (t.isNumericLiteral(value)) return Number(value.text) !== 0;
  if (t.isStringLiteralLike(value)) return value.text.length !== 0;
  if (t.isPrefixUnaryExpression(value) && value.operator === k.ExclamationToken) {
    const test = literalTruth(t, value.operand);
    if (test !== undefined) return !test;
  }
}

// Count only literal iteration bounds. A spread can contribute arbitrarily
// many elements. JS strings iterate by code point, not by UTF-16 code unit.
export function literalIterations(t: Compiler, expr: ts.Expression): number | undefined {
  const v = unwrap(t, expr);
  if (t.isConditionalExpression(v)) {
    const test = literalTruth(t, v.condition);
    if (test !== undefined) return literalIterations(t, test ? v.whenTrue : v.whenFalse);
  }
  if (t.isArrayLiteralExpression(v))
    return v.elements.some(t.isSpreadElement) ? undefined : v.elements.length;
  if (t.isStringLiteralLike(v)) return [...v.text].length;
  if (
    v.kind === t.SyntaxKind.NullKeyword ||
    v.kind === t.SyntaxKind.FalseKeyword ||
    v.kind === t.SyntaxKind.TrueKeyword ||
    t.isNumericLiteral(v) ||
    t.isBigIntLiteral(v) ||
    t.isPrefixUnaryExpression(v) ||
    t.isVoidExpression(v) ||
    (t.isIdentifier(v) && v.text === 'undefined')
  )
    return 0;
}

// A short-circuit assignment can complete without writing anything.
export function writeTarget(t: Compiler, n: ts.Node) {
  const k = t.SyntaxKind;
  if (
    (t.isPrefixUnaryExpression(n) || t.isPostfixUnaryExpression(n)) &&
    (n.operator === k.PlusPlusToken || n.operator === k.MinusMinusToken)
  )
    return n.operand;
  if (!t.isBinaryExpression(n)) return;
  const op = n.operatorToken.kind;
  if (
    op >= k.FirstAssignment &&
    op <= k.LastAssignment &&
    op !== k.AmpersandAmpersandEqualsToken &&
    op !== k.BarBarEqualsToken &&
    op !== k.QuestionQuestionEqualsToken
  )
    return n.left;
}

// Deliberately small control-flow subset. Never look through handlers or
// closures for an uncaught error, or past an unconditional transfer.
type Flow = { exits: boolean; failure: ts.Node | undefined };
const next: Flow = { exits: false, failure: undefined };
const exit: Flow = { exits: true, failure: undefined };

export function flow(
  t: Compiler,
  s: ts.Statement,
  inspect?: (node: ts.Expression) => ts.Node | undefined,
): Flow {
  if (t.isThrowStatement(s)) return { exits: true, failure: s };
  if (t.isBlock(s)) {
    let failure: ts.Node | undefined;
    for (const child of s.statements) {
      const step = flow(t, child, inspect);
      failure ??= step.failure;
      if (step.exits) return failure ? { exits: true, failure } : exit;
    }
    return failure ? { exits: false, failure } : next;
  }
  if (t.isIfStatement(s)) {
    const test = literalTruth(t, s.expression);
    if (test === true) return flow(t, s.thenStatement, inspect);
    if (test === false) return s.elseStatement ? flow(t, s.elseStatement, inspect) : next;
    const yes = flow(t, s.thenStatement, inspect);
    const no = s.elseStatement ? flow(t, s.elseStatement, inspect) : next;
    return {
      exits: yes.exits && no.exits,
      failure: inspect?.(s.expression) ?? yes.failure ?? no.failure,
    };
  }
  if (t.isBreakStatement(s) || t.isContinueStatement(s)) return exit;
  if (t.isReturnStatement(s))
    return s.expression && inspect ? { exits: true, failure: inspect(s.expression) } : exit;
  if (inspect) {
    if (t.isExpressionStatement(s)) return { exits: false, failure: inspect(s.expression) };
    if (t.isVariableStatement(s))
      for (const d of s.declarationList.declarations) {
        const failure = d.initializer && inspect(d.initializer);
        if (failure) return { exits: false, failure };
      }
  }
  return next;
}

// Allow one direct, synchronous call to a local function declaration. Cache
// its own explicit throw once. Discard aliases, reassignment and overloads.
export function localFailures(t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) {
  const candidates = new Map<string, { fn: ts.FunctionDeclaration; failure: ts.Node }>();
  for (const fn of source.statements) {
    if (
      !t.isFunctionDeclaration(fn) ||
      !fn.name ||
      !fn.body ||
      fn.asteriskToken ||
      fn.modifiers?.some((m) => m.kind === t.SyntaxKind.AsyncKeyword)
    )
      continue;
    const { failure } = flow(t, fn.body);
    if (failure) candidates.set(fn.name.text, { fn, failure });
  }
  function visit(n: ts.Node) {
    if (t.isIdentifier(n)) {
      const c = candidates.get(n.text);
      if (c && c.fn.name !== n && !(t.isCallExpression(n.parent) && n.parent.expression === n))
        candidates.delete(n.text);
    }
    if (candidates.size) t.forEachChild(n, visit);
  }
  visit(source);
  return (value: ts.Expression) => {
    if (!t.isCallExpression(value) || value.questionDotToken || !t.isIdentifier(value.expression))
      return;
    const c = candidates.get(value.expression.text);
    if (!c) return;
    const decls = checker.getSymbolAtLocation(value.expression)?.declarations;
    if (decls?.length === 1 && decls[0] === c.fn) return c.failure;
  };
}

export function stateWrite(t: Compiler, statement: ts.Node) {
  if (!t.isExpressionStatement(statement)) return;
  const expr = unwrap(t, statement.expression);
  const target = writeTarget(t, expr);
  if (!target) return;
  const left = unwrap(t, target);
  let base = left;
  while (t.isPropertyAccessExpression(base) || t.isElementAccessExpression(base))
    base = unwrap(t, base.expression);
  if (base.kind === t.SyntaxKind.ThisKeyword && base !== left) return { expr, left };
}

export function fieldName(t: Compiler, left: ts.Expression) {
  if (
    t.isPropertyAccessExpression(left) &&
    unwrap(t, left.expression).kind === t.SyntaxKind.ThisKeyword
  )
    return left.name.text;
  if (
    t.isElementAccessExpression(left) &&
    unwrap(t, left.expression).kind === t.SyntaxKind.ThisKeyword &&
    t.isStringLiteralLike(left.argumentExpression)
  )
    return left.argumentExpression.text;
}

export function reversedUpdate(t: typeof ts, a: ts.Expression, b: ts.Expression) {
  const update = (e: ts.Expression) =>
    (t.isPrefixUnaryExpression(e) || t.isPostfixUnaryExpression(e)) &&
    (e.operator === t.SyntaxKind.PlusPlusToken || e.operator === t.SyntaxKind.MinusMinusToken)
      ? e
      : undefined;
  const first = update(a),
    second = update(b);
  if (!first || !second || first.operator === second.operator) return false;
  const name = fieldName(t, unwrap(t, first.operand));
  return name !== undefined && name === fieldName(t, unwrap(t, second.operand));
}

// A temporary counter adjustment can be undone before the next statement.
// Only cancel adjacent, standalone inverses. Keep every other write and
// never move the pair across a call, branch, return or possible failure.
export function* progressStatements(t: Compiler, statements: readonly ts.Statement[]) {
  for (let i = 0; i < statements.length; i++) {
    const current = statements[i]!;
    const next = statements[i + 1];
    if (
      next &&
      t.isExpressionStatement(current) &&
      t.isExpressionStatement(next) &&
      reversedUpdate(t, unwrap(t, current.expression), unwrap(t, next.expression))
    ) {
      i++;
      continue;
    }
    yield current;
  }
}

// Index mutations lazily, and by binding. A local initialized from the same
// slot can be either a rollback snapshot or a changed accumulator.
export function snapshotGuard(t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) {
  let updates: Map<ts.Symbol, number> | undefined;
  function index(root: ts.Node) {
    const found = new Map<ts.Symbol, number>();
    function visit(n: ts.Node): void {
      if (t.isIfStatement(n)) {
        const test = literalTruth(t, n.expression);
        if (test === true) return visit(n.thenStatement);
        if (test === false) {
          if (n.elseStatement) visit(n.elseStatement);
          return;
        }
      }
      const left = writeTarget(t, n);
      const target = left && unwrap(t, left);
      if (target && t.isIdentifier(target)) {
        const symbol = checker.getSymbolAtLocation(target);
        // A write in a nested function body need not have happened before
        // this assignment, even if it appears earlier in the source.
        if (
          symbol?.valueDeclaration &&
          !found.has(symbol) &&
          t.findAncestor(symbol.valueDeclaration, t.isFunctionLike) ===
            t.findAncestor(n, t.isFunctionLike)
        )
          found.set(symbol, n.pos);
      }
      t.forEachChild(n, visit);
    }
    visit(root);
    return found;
  }
  return ({ expr, left }: NonNullable<ReturnType<typeof stateWrite>>) => {
    if (!t.isBinaryExpression(expr) || expr.operatorToken.kind !== t.SyntaxKind.EqualsToken)
      return false;
    let value = unwrap(t, expr.right);
    if (t.isIdentifier(value)) {
      const symbol = checker.getSymbolAtLocation(value);
      const decl = symbol?.valueDeclaration;
      if (
        !symbol ||
        !decl ||
        !t.isVariableDeclaration(decl) ||
        !decl.initializer ||
        !t.isIdentifier(decl.name) ||
        !t.isVariableDeclarationList(decl.parent)
      )
        return false;
      value = unwrap(t, decl.initializer);
      if (!(decl.parent.flags & t.NodeFlags.Const)) {
        updates ??= index(source);
        const first = updates.get(symbol);
        if (first !== undefined && first < expr.pos) return false;
      }
    }
    const key = fieldName(t, left);
    return key !== undefined
      ? fieldName(t, value) === key
      : left.getText(source) === value.getText(source);
  };
}
