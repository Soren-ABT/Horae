import { createRequire } from 'node:module';
import type ts from 'typescript';
import { literalTruth, unwrap, writeTarget } from './coding-state-flow.js';
import type { ObserveSource } from './coding-state-links.js';
import { reviewState, type StateRisk } from './coding-state-review.js';

type Finding = { kind: 'syntax' | 'const-write'; line: number; column: number };
type Review = { issue?: Finding; risk?: StateRisk };
const requireCompiler = createRequire(import.meta.url);

// Inspect only assignment targets, never property keys, receivers or default
// values. Object shorthand needs the binding behind the synthesized property.
function constWrite(t: typeof ts, checker: ts.TypeChecker, source: ts.SourceFile) {
  function target(n: ts.Node): ts.Identifier | undefined {
    if (t.isIdentifier(n) || t.isShorthandPropertyAssignment(n)) {
      const symbol = t.isIdentifier(n)
        ? checker.getSymbolAtLocation(n)
        : checker.getShorthandAssignmentValueSymbol(n);
      if (symbol?.declarations?.length !== 1) return;
      let decl = symbol.valueDeclaration;
      while (decl && t.isBindingElement(decl)) decl = decl.parent.parent;
      if (
        decl &&
        t.isVariableDeclaration(decl) &&
        t.isVariableDeclarationList(decl.parent) &&
        (decl.parent.flags & t.NodeFlags.Const) !== 0
      )
        return t.isIdentifier(n) ? n : n.name;
    }
    if (t.isParenthesizedExpression(n) || t.isSpreadElement(n) || t.isSpreadAssignment(n))
      return target(n.expression);
    if (t.isPropertyAssignment(n)) return target(n.initializer);
    if (t.isBinaryExpression(n) && n.operatorToken.kind === t.SyntaxKind.EqualsToken)
      return target(n.left);
    if (t.isObjectLiteralExpression(n) || t.isArrayLiteralExpression(n))
      return t.forEachChild(n, target);
  }
  // One pass. Propagate definite transfers only through blocks and if
  // statements. Never treat a return inside a closure as its caller's exit.
  const exits = new WeakSet<ts.Statement>();
  function visit(n: ts.Node): ts.Identifier | undefined {
    if (t.isWithStatement(n)) return;
    if (t.isBlock(n) || t.isSourceFile(n)) {
      let ended = false;
      for (const s of n.statements) {
        if (ended && !t.isFunctionDeclaration(s)) continue;
        const found = visit(s);
        if (found) return found;
        ended ||= exits.has(s);
      }
      if (ended && t.isBlock(n)) exits.add(n);
      return;
    }
    if (t.isIfStatement(n)) {
      const test = literalTruth(t, n.expression);
      const yes = test === false ? undefined : n.thenStatement;
      const no = test === true ? undefined : n.elseStatement;
      const found = visit(n.expression) ?? (yes && visit(yes)) ?? (no && visit(no));
      if ((!yes || exits.has(yes)) && (test === true || (no && exits.has(no)))) exits.add(n);
      return found;
    }
    if (t.isConditionalExpression(n)) {
      const test = literalTruth(t, n.condition);
      if (test !== undefined) return visit(test ? n.whenTrue : n.whenFalse);
    }
    if (t.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      const k = t.SyntaxKind;
      if (
        op === k.AmpersandAmpersandToken ||
        op === k.BarBarToken ||
        op === k.QuestionQuestionToken
      ) {
        const value = literalTruth(t, n.left);
        if (
          value !== undefined &&
          (op === k.QuestionQuestionToken
            ? unwrap(t, n.left).kind !== k.NullKeyword
            : value === (op === k.BarBarToken))
        )
          return;
      }
    }
    if (t.isForOfStatement(n)) {
      const iterable = unwrap(t, n.expression);
      if (
        (t.isArrayLiteralExpression(iterable) && !iterable.elements.length) ||
        (t.isStringLiteralLike(iterable) && !iterable.text)
      )
        return;
    }
    if (t.isWhileStatement(n) && literalTruth(t, n.expression) === false) return;
    if (t.isForStatement(n) && n.condition && literalTruth(t, n.condition) === false)
      return n.initializer && visit(n.initializer);
    if (
      t.isReturnStatement(n) ||
      t.isThrowStatement(n) ||
      t.isBreakStatement(n) ||
      t.isContinueStatement(n)
    )
      exits.add(n);
    const left = t.isForInStatement(n) || t.isForOfStatement(n) ? n.initializer : writeTarget(t, n);
    return (left && target(left)) ?? t.forEachChild(n, visit);
  }
  return visit(source);
}

// No project lookup, emit, imports, configuration, type packages or plugins.
// Use binding only, so a property write and a shadowed parameter aren't
// mistaken for an assignment to an outer immutable variable.
function inspect(
  compiler: typeof ts,
  source: ts.SourceFile,
  includeState: boolean,
  observe?: ObserveSource,
): Review | undefined {
  const program = compiler.createProgram(
    [source.fileName],
    {
      noResolve: true,
      noLib: true,
      noEmit: true,
      allowJs: true,
      types: [],
      target: compiler.ScriptTarget.Latest,
    },
    {
      getSourceFile: (name) => (name === source.fileName ? source : undefined),
      getDefaultLibFileName: () => '',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getDirectories: () => [],
      fileExists: (name) => name === source.fileName,
      readFile: (name) => (name === source.fileName ? source.text : undefined),
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
    },
  );
  const at = (kind: Finding['kind'], pos: number) => {
    const { line, character } = source.getLineAndCharacterOfPosition(pos);
    return { kind, line: line + 1, column: character + 1 };
  };
  const syntax = program
    .getSyntacticDiagnostics(source)
    .find((d) => d.start !== undefined && d.category === compiler.DiagnosticCategory.Error);
  if (syntax?.start !== undefined) return { issue: at('syntax', syntax.start) };
  const checker = program.getTypeChecker();
  const write = constWrite(compiler, checker, source);
  if (write) return { issue: at('const-write', write.getStart(source)) };
  const risk = includeState && reviewState(compiler, source, checker);
  observe?.(compiler, source, checker);
  if (risk) return { risk };
}

/** Optional, bounded review of an already visible file. No diagnostic is a
 * test result. Only fixed labels and numeric positions leave this module. */
export function reviewExtension(path: string, text: string) {
  const extension = /\.(?:[cm]?[jt]s|[jt]sx)$/i.exec(path)?.[0].toLowerCase();
  if (!extension || /\.d\.[cm]?ts$/i.test(path) || Buffer.byteLength(text) > 32768) return;
  return extension;
}

function analyze(path: string, text: string, includeState: boolean, observe?: ObserveSource) {
  const extension = reviewExtension(path, text);
  if (!extension) return;
  try {
    const compiler = requireCompiler('typescript') as typeof ts;
    const file = compiler.createSourceFile(
      '/input' + extension,
      text,
      compiler.ScriptTarget.Latest,
      true,
    );
    return inspect(compiler, file, includeState, observe);
  } catch {
    // Compiler unavailability and exceptional inputs supply no evidence.
    return;
  }
}

export function codingDiagnostic(path: string, text: string) {
  return analyze(path, text, false)?.issue;
}

// Check the same source and syntax gates, without a second state analysis.
export function observeModule(path: string, text: string, observe: ObserveSource) {
  analyze(path, text, false, observe);
}

export function codingReview(path: string, text: string, observe?: ObserveSource) {
  return analyze(path, text, true, observe);
}
