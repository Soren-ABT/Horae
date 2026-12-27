import type ts from 'typescript';
import {
  fieldName,
  flow,
  literalIterations,
  progressStatements,
  reversedUpdate,
  snapshotGuard,
  stateWrite,
  unwrap,
} from './coding-state-flow.js';

export type StateRisk = {
  kind: 'state-before-failure' | 'state-across-iterations';
  line: number;
  column: number;
  failureLine: number;
};

function validJsonLiteral(t: typeof ts, call: ts.CallExpression) {
  if (call.arguments.length !== 1) return false;
  const input = unwrap(t, call.arguments[0]!);
  if (!t.isStringLiteralLike(input)) return false;
  try {
    JSON.parse(input.text);
    return true;
  } catch {
    return false;
  }
}

// Only suggest a review. An API can intentionally commit partial progress.
// Keep the search local to method bodies and their direct for-of loops.
export function reviewState(t: typeof ts, source: ts.SourceFile, checker: ts.TypeChecker) {
  const risk = (kind: StateRisk['kind'], write: ts.Node, failure: ts.Node): StateRisk => {
    const point = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source));
    const { line, character } = point(write);
    return { kind, line: line + 1, column: character + 1, failureLine: point(failure).line + 1 };
  };

  const restores = snapshotGuard(t, source, checker);
  function block(body: ts.Block, loop: boolean): StateRisk | undefined {
    let firstWrite: ts.Expression | undefined;
    let priorFailure: ts.Node | undefined;
    function guarded(node: ts.Node): boolean {
      if (t.isFunctionLike(node) || t.isClassLike(node) || t.isIterationStatement(node, false))
        return false;
      const write = stateWrite(t, node);
      return (
        t.isTryStatement(node) ||
        t.isWithStatement(node) ||
        // The receiver may have restored its own state in another method.
        (!!firstWrite &&
          t.isCallExpression(node) &&
          fieldName(t, unwrap(t, node.expression)) !== undefined) ||
        (!!firstWrite && !!write && reversedUpdate(t, firstWrite, write.expr)) ||
        (!!write && restores(write)) ||
        !!t.forEachChild(node, guarded)
      );
    }
    function parse(node: ts.Node): ts.Node | undefined {
      if (t.isFunctionLike(node) || t.isClassLike(node) || t.isConditionalExpression(node)) return;
      if (
        t.isBinaryExpression(node) &&
        (node.operatorToken.kind === t.SyntaxKind.AmpersandAmpersandToken ||
          node.operatorToken.kind === t.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === t.SyntaxKind.QuestionQuestionToken ||
          node.operatorToken.kind === t.SyntaxKind.AmpersandAmpersandEqualsToken ||
          node.operatorToken.kind === t.SyntaxKind.BarBarEqualsToken ||
          node.operatorToken.kind === t.SyntaxKind.QuestionQuestionEqualsToken)
      )
        return parse(node.left);
      if (t.isCallExpression(node)) {
        const callee = node.expression;
        if (
          t.isPropertyAccessExpression(callee) &&
          callee.name.text === 'parse' &&
          t.isIdentifier(callee.expression) &&
          callee.expression.text === 'JSON' &&
          !checker.getSymbolAtLocation(callee.expression) &&
          !validJsonLiteral(t, node)
        )
          return node;
      }
      return t.forEachChild(node, parse);
    }
    for (const statement of progressStatements(t, body.statements)) {
      if (guarded(statement)) return;
      const { failure: fail, exits } = flow(t, statement, parse);
      if (fail && firstWrite) return risk('state-before-failure', firstWrite, fail);
      if (t.isContinueStatement(statement)) break;
      if (exits) return;
      priorFailure ??= fail;
      // Keep existing direct-assignment locations stable. An increment is
      // still useful evidence when no explicit assignment precedes failure.
      const change = stateWrite(t, statement)?.expr;
      if (
        change &&
        (!firstWrite || (!t.isBinaryExpression(firstWrite) && t.isBinaryExpression(change)))
      )
        firstWrite = change;
    }
    if (loop && firstWrite && priorFailure && priorFailure.pos < firstWrite.pos)
      return risk('state-across-iterations', firstWrite, priorFailure);
  }
  function visit(node: ts.Node): StateRisk | undefined {
    if (t.isMethodDeclaration(node) && node.body) {
      const direct = block(node.body, false);
      if (direct) return direct;
      for (const s of node.body.statements) {
        if (flow(t, s).exits) break;
        if (!t.isForOfStatement(s) || !t.isBlock(s.statement)) continue;
        const iterations = literalIterations(t, s.expression);
        if (iterations === 0) continue;
        const repeated = block(s.statement, iterations !== 1);
        if (repeated) return repeated;
      }
      return;
    }
    if (t.isFunctionLike(node) || t.isWithStatement(node) || t.isTryStatement(node)) return;
    return t.forEachChild(node, visit);
  }
  return visit(source);
}
