import type ts from 'typescript';
import { fieldName, literalTruth, writeTarget } from './coding-state-flow.js';

type Compiler = typeof ts;
// A synchronous helper first slices a parameter at another parameter,
// then advances the shared cursor by a bare argument, before parsing.
export function sliceCounter(
  t: Compiler,
  checker: ts.TypeChecker,
  m: ts.MethodDeclaration,
  sum: ts.Expression,
) {
  const statements = m.body?.statements;
  const first = statements?.[0];
  if (
    !first ||
    !t.isVariableStatement(first) ||
    first.declarationList.declarations.length !== 1 ||
    statements?.[1] !== sum.parent ||
    !t.isBinaryExpression(sum) ||
    sum.operatorToken.kind !== t.SyntaxKind.PlusEqualsToken ||
    m.parameters.some((p) => !t.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)
  )
    return;
  const slice = first.declarationList.declarations[0]!.initializer;
  if (
    !slice ||
    !t.isCallExpression(slice) ||
    slice.questionDotToken ||
    slice.arguments.length !== 2 ||
    !t.isPropertyAccessExpression(slice.expression) ||
    slice.expression.questionDotToken ||
    !['slice', 'subarray'].includes(slice.expression.name.text)
  )
    return;
  const shared = fieldName(t, sum.left);
  const counterChanged = (n: ts.Node): boolean => {
    const target = writeTarget(t, n);
    if (target && n !== sum && fieldName(t, target) === shared) return true;
    return !!t.forEachChild(n, counterChanged);
  };
  if (m.body && counterChanged(m.body)) return;
  const slot = (e: ts.Expression) =>
    t.isIdentifier(e)
      ? m.parameters.findIndex((p) => p === checker.getSymbolAtLocation(e)?.valueDeclaration)
      : -1;
  const data = slot(slice.expression.expression),
    start = slot(slice.arguments[0]!),
    amount = slot(sum.right);
  if (Math.min(data, start, amount) >= 0 && new Set([data, start, amount]).size === 3)
    return { data, start, amount, arity: m.parameters.length, sum };
}

type Counter = NonNullable<ReturnType<typeof sliceCounter>>;

function initialCursor(t: Compiler, checker: ts.TypeChecker, scan: ts.WhileStatement, e: ts.Node) {
  const id = t.isIdentifier(e) && checker.getSymbolAtLocation(e);
  const d = id && id.valueDeclaration;
  if (
    !id ||
    !d ||
    !t.isVariableDeclaration(d) ||
    !d.initializer ||
    !t.isNumericLiteral(d.initializer) ||
    d.initializer.text !== '0' ||
    !t.isVariableDeclarationList(d.parent) ||
    !(d.parent.flags & t.NodeFlags.Let) ||
    d.parent.parent.parent !== scan.parent ||
    d.pos >= scan.pos
  )
    return;
  return id;
}

// Require a scan of the same input and an adjacent cursor transfer.
// Swapping an absolute end for a span (end - start) breaks the match.
export function summedEnd(
  t: Compiler,
  checker: ts.TypeChecker,
  body: ts.Block,
  counters: Map<string, Counter>,
) {
  const k = t.SyntaxKind;
  const symbol = (e: ts.Node) => (t.isIdentifier(e) ? checker.getSymbolAtLocation(e) : undefined);
  for (const s of body.statements) {
    if (t.isReturnStatement(s) || t.isThrowStatement(s)) return;
    if (
      !t.isWhileStatement(s) ||
      !t.isBlock(s.statement) ||
      !t.isBinaryExpression(s.expression) ||
      s.expression.operatorToken.kind !== k.LessThanToken
    )
      continue;
    const index = initialCursor(t, checker, s, s.expression.left);
    const list = s.statement.statements,
      head = list[0],
      tail = list.at(-1);
    if (!index || !head || !t.isVariableStatement(head) || !tail || !t.isExpressionStatement(tail))
      continue;
    const get = head.declarationList.declarations[0]?.initializer,
      step = tail.expression;
    if (
      !get ||
      !t.isElementAccessExpression(get) ||
      symbol(get.argumentExpression) !== index ||
      !(
        (t.isPostfixUnaryExpression(step) &&
          symbol(step.operand) === index &&
          step.operator === k.PlusPlusToken) ||
        (t.isBinaryExpression(step) &&
          step.operatorToken.kind === k.PlusEqualsToken &&
          symbol(step.left) === index &&
          t.isNumericLiteral(step.right) &&
          step.right.text === '1')
      )
    )
      continue;
    const data = symbol(get.expression);
    if (!data || get.questionDotToken) continue;
    let bound = s.expression.right;
    if (t.isIdentifier(bound)) {
      const d = symbol(bound)?.valueDeclaration;
      if (
        !d ||
        !t.isVariableDeclaration(d) ||
        !d.initializer ||
        !t.isVariableDeclarationList(d.parent) ||
        !(d.parent.flags & t.NodeFlags.Const) ||
        d.parent.parent.parent !== body ||
        d.pos > s.pos
      )
        continue;
      bound = d.initializer;
    }
    if (
      !t.isPropertyAccessExpression(bound) ||
      bound.questionDotToken ||
      bound.name.text !== 'length' ||
      symbol(bound.expression) !== data
    )
      continue;
    const after = (x: ts.Expression) =>
      t.isBinaryExpression(x) &&
      x.operatorToken.kind === k.PlusToken &&
      symbol(x.left) === index &&
      t.isNumericLiteral(x.right) &&
      x.right.text === '1';
    for (const branch of list) {
      if (
        !t.isIfStatement(branch) ||
        literalTruth(t, branch.expression) !== undefined ||
        branch.elseStatement ||
        !t.isBlock(branch.thenStatement)
      )
        continue;
      const statements = branch.thenStatement.statements,
        before = statements.at(-2),
        last = statements.at(-1);
      if (!before || !t.isExpressionStatement(before) || !last || !t.isExpressionStatement(last))
        continue;
      const call = before.expression,
        move = last.expression;
      if (
        !t.isCallExpression(call) ||
        call.questionDotToken ||
        !t.isPropertyAccessExpression(call.expression) ||
        call.expression.questionDotToken ||
        !t.isBinaryExpression(move) ||
        move.operatorToken.kind !== k.EqualsToken ||
        !after(move.right)
      )
        continue;
      const cursor = initialCursor(t, checker, s, move.left),
        target = fieldName(t, call.expression),
        c = target && counters.get(target);
      if (
        !c ||
        !cursor ||
        cursor === index ||
        call.arguments.length !== c.arity ||
        call.arguments.some(t.isSpreadElement) ||
        symbol(call.arguments[c.start]!) !== cursor ||
        symbol(call.arguments[c.data]!) !== data ||
        !after(call.arguments[c.amount]!)
      )
        continue;
      const blocked = (n: ts.Node): boolean => {
        if (
          t.isBreakStatement(n) ||
          t.isContinueStatement(n) ||
          t.isReturnStatement(n) ||
          t.isFunctionLike(n) ||
          t.isThrowStatement(n) ||
          t.isTryStatement(n) ||
          t.isIterationStatement(n, false) ||
          (n !== call && t.isCallExpression(n) && fieldName(t, n.expression))
        )
          return true;
        const w =
          writeTarget(t, n) ??
          (t.isBinaryExpression(n) &&
          n.operatorToken.kind >= k.FirstAssignment &&
          n.operatorToken.kind <= k.LastAssignment
            ? n.left
            : undefined);
        if (
          w &&
          n !== move &&
          n !== step &&
          (!t.isIdentifier(w) || [cursor, index, data].some((id) => id === symbol(w)))
        )
          return true;
        return !!t.forEachChild(n, blocked);
      };
      return blocked(s.statement) ? undefined : c.sum;
    }
  }
}
