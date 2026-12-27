import type ts from 'typescript';
type Compiler = typeof ts;
type Site = ts.PropertyAccessExpression;
type Fn = ts.CallExpression;

const reflective = new Set(
  'Reflect eval globalThis Proxy prototype __proto__ getPrototypeOf setPrototypeOf defineProperty defineProperties __defineGetter__ __defineSetter__ assign'.split(
    ' ',
  ),
);

function fields(t: Compiler, x: ts.Expression) {
  if (!t.isObjectLiteralExpression(x) || !x.properties.length) return;
  const keys = new Set<string>();
  for (const p of x.properties) {
    if (
      !(t.isPropertyAssignment(p) || t.isShorthandPropertyAssignment(p)) ||
      !t.isIdentifier(p.name) ||
      keys.has(p.name.text)
    )
      return;
    keys.add(p.name.text);
  }
  return keys;
}

// No branch folding or inferred control flow. Avoid late references after
// literal exits, unstructured transfers, loops and short-circuiting guards.
function active(t: Compiler, s: ts.Statement) {
  function exits(st: ts.Statement): boolean {
    if (t.isBlock(st)) return st.statements.some(exits);
    if (!t.isIfStatement(st))
      return !(t.isExpressionStatement(st) || t.isVariableStatement(st) || t.isEmptyStatement(st));
    const a = exits(st.thenStatement),
      b = !!st.elseStatement && exits(st.elseStatement);
    if (a === b) return a;
    const reads = (n: ts.Node): boolean =>
      t.isPropertyAccessExpression(n) ||
      (t.isBinaryExpression(n) &&
        t.isIdentifier(n.left) &&
        [
          t.SyntaxKind.EqualsEqualsToken,
          t.SyntaxKind.EqualsEqualsEqualsToken,
          t.SyntaxKind.ExclamationEqualsToken,
          t.SyntaxKind.ExclamationEqualsEqualsToken,
        ].includes(n.operatorToken.kind) &&
        (n.right.kind === t.SyntaxKind.NullKeyword ||
          (t.isIdentifier(n.right) && n.right.text === 'undefined'))) ||
      !!t.forEachChild(n, reads);
    return !reads(st.expression);
  }
  return t.isBlock(s.parent) && !s.parent.statements.some((x) => x.end <= s.pos && exits(x));
}

function context(t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) {
  const names = new Map<string, ts.Identifier[]>(),
    writes = new Set<string>(),
    candidates: ts.VariableDeclaration[] = [];
  let dynamic = false;
  const all = (k: string) => names.get(k) ?? [];
  function collect(n: ts.Node) {
    if (dynamic) return;
    if (
      (t.isForOfStatement(n) || t.isForInStatement(n)) &&
      !t.isVariableDeclarationList(n.initializer)
    )
      dynamic = true;
    if (t.isWithStatement(n) || t.isElementAccessExpression(n) || t.isDecorator(n)) dynamic = true;
    if (t.isIdentifier(n)) {
      if (reflective.has(n.text)) dynamic = true;
      const items = all(n.text);
      items.push(n);
      names.set(n.text, items);
    }
    if (
      t.isBinaryExpression(n) &&
      n.operatorToken.kind >= t.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= t.SyntaxKind.LastAssignment
    ) {
      if (t.isPropertyAccessExpression(n.left)) writes.add(n.left.name.text);
      else if (!t.isIdentifier(n.left)) dynamic = true;
    }
    if (
      t.isVariableDeclaration(n) &&
      !n.type &&
      n.initializer &&
      t.isObjectLiteralExpression(n.initializer) &&
      t.isVariableDeclarationList(n.parent) &&
      n.parent.flags & t.NodeFlags.Const
    )
      candidates.push(n);
    t.forEachChild(n, collect);
  }
  collect(source);
  if (dynamic || !candidates.length || candidates.length > 8) return;
  const symbol = (id: ts.Identifier) =>
    t.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id);
  // Distinct loop bindings often share a name. Group that name's uses
  // once, or a large sequence of short loops requires quadratic lookups.
  const indexed = new Set<string>(),
    bySymbol = new Map<ts.Symbol, ts.Identifier[]>();
  const uses = (id: ts.Identifier) => {
    const key = symbol(id);
    if (!key) throw Error('unbound local');
    if (!indexed.has(id.text)) {
      for (const item of all(id.text)) {
        const binding = symbol(item);
        if (!binding) continue;
        const list = bySymbol.get(binding) ?? [];
        list.push(item);
        bySymbol.set(binding, list);
      }
      indexed.add(id.text);
    }
    return bySymbol.get(key)!.filter((n) => n !== id);
  };
  const fresh = (v: ts.Expression, name: string) =>
    t.isNewExpression(v) &&
    !v.arguments?.length &&
    t.isIdentifier(v.expression) &&
    v.expression.text === name &&
    !symbol(v.expression);
  return { t, all, uses, fresh, writes, candidates, symbol };
}
type Context = NonNullable<ReturnType<typeof context>>;

function member(t: Compiler, n: ts.Node) {
  const s = n.parent;
  if (t.isPropertyAccessExpression(s) && s.expression === n && !s.questionDotToken) return s;
}
function invoke(t: Compiler, s: Site) {
  const c = s.parent;
  if (t.isCallExpression(c) && c.expression === s && !c.questionDotToken) return c;
}
function method(t: Compiler, n: ts.Expression, k: string) {
  if (t.isPropertyAccessExpression(n) && !n.questionDotToken && n.name.text === k)
    return n.expression;
}

// Require corroboration for a published owner. The same class must call
// this member on an item of the same-named collection. Only plain member
// accesses on the iteration binding count. An alias could initialize it.
function consumer(
  c: Context,
  cls: ts.ClassDeclaration,
  source: ts.PropertyAssignment,
  key: string,
) {
  const { t, all, uses } = c;
  let evidence = false;
  for (const id of all(source.name.getText())) {
    if (id === source.name) continue;
    const item = id.parent;
    if (
      !t.isPropertyAccessExpression(item) ||
      item.name !== id ||
      id.pos < cls.pos ||
      id.end > cls.end
    )
      return false;
    const loop = item.parent;
    if (t.isForOfStatement(loop) && loop.expression === item) {
      if (
        !t.isVariableDeclarationList(loop.initializer) ||
        !(loop.initializer.flags & t.NodeFlags.Const)
      )
        return false;
      const x = loop.initializer.declarations[0]?.name;
      if (!x || !t.isIdentifier(x)) return false;
      for (const use of uses(x)) {
        const site = member(t, use);
        if (!site) return false;
        const call = invoke(t, site);
        if (
          site.name.text === key &&
          call &&
          t.isExpressionStatement(call.parent) &&
          active(t, call.parent)
        )
          evidence = true;
      }
    } else {
      const op = member(t, item);
      if (
        !op ||
        !(
          op.name.text === 'size' ||
          (['add', 'delete', 'clear'].includes(op.name.text) && invoke(t, op))
        )
      )
        return false;
    }
  }
  return evidence;
}

function equality(t: Compiler, p: ts.Node) {
  return (
    t.isBinaryExpression(p) &&
    (p.operatorToken.kind === t.SyntaxKind.EqualsEqualsEqualsToken ||
      p.operatorToken.kind === t.SyntaxKind.ExclamationEqualsEqualsToken)
  );
}

// The shifted owner may flow into one visible local method. A further
// handoff could initialize the members outside this source file.
function consumed(
  c: Context,
  cls: ts.ClassDeclaration,
  name: ts.BindingName,
  follow = true,
): boolean {
  const { t } = c;
  if (!t.isIdentifier(name)) return false;
  return c.uses(name).every((id) => {
    if (member(t, id) || equality(t, id.parent)) return true;
    const call = id.parent;
    if (
      !follow ||
      !t.isCallExpression(call) ||
      call.arguments[0] !== id ||
      !t.isPropertyAccessExpression(call.expression) ||
      call.expression.expression.kind !== t.SyntaxKind.ThisKeyword
    )
      return false;
    const k = call.expression.name.text;
    const [target, ...others] = cls.members.filter(
      (m) => m.name && t.isIdentifier(m.name) && m.name.text === k,
    );
    return (
      !!target &&
      !others.length &&
      t.isMethodDeclaration(target) &&
      !!target.body &&
      !!target.parameters[0] &&
      consumed(c, cls, target.parameters[0].name, false)
    );
  });
}

// Reject an injected table, a shadowed Map, a second publication, an
// overridden field or a read through an alias.
function localRegistry(
  c: Context,
  cls: ts.ClassDeclaration,
  call: Fn,
  origin: ts.Expression,
  verb: 'set' | 'push',
) {
  const { t, all } = c;
  const target = method(t, call.expression, verb);
  if (
    !target ||
    !t.isPropertyAccessExpression(target) ||
    target.expression.kind !== t.SyntaxKind.ThisKeyword
  )
    return;
  // Cap recursive one-hop method checks on oversized dispatchers.
  if (all(target.name.text).length > 64) return;
  let ready = false;
  for (const id of all(target.name.text)) {
    const field = id.parent,
      op = field.parent;
    if (
      id.pos < cls.pos ||
      id.end > cls.end ||
      !t.isPropertyAccessExpression(field) ||
      field.expression.kind !== t.SyntaxKind.ThisKeyword
    )
      return;
    if (
      t.isBinaryExpression(op) &&
      op.left === field &&
      op.operatorToken.kind === t.SyntaxKind.EqualsToken
    ) {
      if (
        ready ||
        !t.isConstructorDeclaration(op.parent.parent.parent) ||
        !(verb === 'set'
          ? c.fresh(op.right, 'Map')
          : t.isArrayLiteralExpression(op.right) && !op.right.elements.length)
      )
        return;
      ready = true;
    } else if (field !== target) {
      const m = member(t, field);
      if (!m) return;
      if (verb === 'push' && m.name.text === 'length') continue;
      const read = invoke(t, m);
      if (!read) return;
      if (verb === 'set') {
        if (m.name.text === 'get' && read !== origin && !equality(t, read.parent)) return;
        if (!['get', 'has', 'delete'].includes(m.name.text)) return;
      } else if (m.name.text === 'shift') {
        if (!t.isVariableDeclaration(read.parent) || !consumed(c, cls, read.parent.name)) return;
      } else if (!(
        m.name.text === 'indexOf' ||
        (m.name.text === 'splice' && read.arguments.length <= 2)
      ))
        return;
    }
  }
  if (ready) return target.name.text;
}

function storage(c: Context, d: ts.VariableDeclaration, add: Fn, del: Fn, suspect: Site) {
  const { t, uses, writes } = c;
  const a = method(t, add.expression, 'add'),
    b = method(t, del.expression, 'delete');
  if (
    !a ||
    !b ||
    add.end > del.pos ||
    del.end > suspect.pos ||
    del.parent.parent !== suspect.parent.parent.parent
  )
    return;
  const slot = t.isPropertyAccessExpression(a) ? a.name.text : undefined;
  const x = slot ? method(t, a, slot) : a,
    y = slot ? method(t, b, slot) : b;
  if (!x || !y || !t.isIdentifier(x) || !t.isIdentifier(y)) return;
  const binding = c.symbol(x);
  const decl = binding?.valueDeclaration,
    block = d.parent.parent.parent;
  if (
    !decl ||
    !t.isVariableDeclaration(decl) ||
    !t.isIdentifier(decl.name) ||
    decl.parent.parent.parent !== block ||
    !decl.initializer ||
    decl.end > d.pos ||
    c.symbol(y) !== binding
  )
    return;
  let value = decl.initializer;
  const cls = block.parent.parent;
  const lookup = t.isCallExpression(value) ? method(t, value.expression, 'get') : undefined;
  let local: ts.Expression | undefined = lookup ? undefined : value,
    registered = false;
  for (const use of uses(decl.name)) {
    if (use === x || use === y) continue;
    const p = use.parent;
    if (slot && member(t, use)?.name.text === slot && member(t, p)?.name.text === 'size') continue;
    if (!lookup || !slot || !t.isClassDeclaration(cls) || cls.heritageClauses?.length) return;
    if (
      t.isBinaryExpression(p) &&
      p.left === use &&
      !local &&
      p.operatorToken.kind === t.SyntaxKind.EqualsToken
    ) {
      const body = p.parent.parent,
        guard = body.parent;
      if (
        !t.isBlock(body) ||
        !t.isIfStatement(guard) ||
        guard.thenStatement !== body ||
        !t.isPrefixUnaryExpression(guard.expression) ||
        guard.expression.operator !== t.SyntaxKind.ExclamationToken ||
        !t.isIdentifier(guard.expression.operand) ||
        c.symbol(guard.expression.operand) !== binding
      )
        return;
      local = p.right;
    } else if (t.isPrefixUnaryExpression(p) && p.operator === t.SyntaxKind.ExclamationToken)
      continue;
    else if (
      t.isCallExpression(p) &&
      t.isExpressionStatement(p.parent) &&
      p.arguments.at(-1) === use
    ) {
      if (p.pos > suspect.end && p.end < suspect.parent.parent.parent.end) continue;
      if (p.end > d.pos) return;
      if (p.arguments.length === 1 && localRegistry(c, cls, p, value, 'push')) continue;
      if (
        p.arguments.length !== 2 ||
        !t.isPropertyAccessExpression(lookup) ||
        lookup.expression.kind !== t.SyntaxKind.ThisKeyword ||
        localRegistry(c, cls, p, value, 'set') !== lookup.name.text
      )
        return;
      registered = true;
    } else return;
  }
  if (!local || local.end > d.pos) return;
  if (!slot) return c.fresh(local, 'Set');
  if (!fields(t, local) || !t.isObjectLiteralExpression(local) || writes.has(slot)) return;
  const set = local.properties.find(
    (p) => p.name && t.isIdentifier(p.name) && p.name.text === slot,
  );
  if (!set || !t.isPropertyAssignment(set) || !c.fresh(set.initializer, 'Set')) return;
  return (
    !lookup || (registered && t.isClassDeclaration(cls) && consumer(c, cls, set, suspect.name.text))
  );
}

function examine(c: Context, d: ts.VariableDeclaration) {
  const { t, uses, writes } = c,
    statement = d.parent.parent,
    block = statement.parent;
  if (
    !d.initializer ||
    !t.isIdentifier(d.name) ||
    c.symbol(d.name)?.declarations?.length !== 1 ||
    !t.isVariableStatement(statement) ||
    !t.isBlock(block) ||
    !t.isFunctionLike(block.parent) ||
    !active(t, statement)
  )
    return;
  const known = fields(t, d.initializer);
  if (!known) return;
  const handoff: Fn[] = [];
  let call: Site | undefined, result: Site | undefined, callback: ts.Identifier | undefined;
  for (const id of uses(d.name)) {
    if (id.pos < d.end) return;
    const p = id.parent,
      up = p.parent;
    const site = member(t, id);
    if (!site) {
      if (
        !t.isCallExpression(p) ||
        p.arguments.length !== 1 ||
        p.arguments[0] !== id ||
        p.questionDotToken ||
        !t.isExpressionStatement(up) ||
        !active(t, up)
      )
        return;
      handoff.push(p);
    } else if (invoke(t, site) && t.isExpressionStatement(up.parent) && active(t, up.parent)) {
      if (call) return;
      call = site;
    } else if (t.isReturnStatement(up) && up.parent === block && active(t, up)) {
      if (result) return;
      result = site;
    } else {
      if (t.isCallExpression(up) || t.isTaggedTemplateExpression(up)) return;
      known.add(site.name.text);
      if (
        t.isBinaryExpression(up) &&
        up.left === site &&
        up.operatorToken.kind === t.SyntaxKind.EqualsToken &&
        t.isIdentifier(up.right) &&
        t.isExpressionStatement(up.parent) &&
        up.parent.parent === block &&
        active(t, up.parent)
      )
        callback = up.right;
    }
  }
  if (
    !call ||
    !result ||
    call.end >= result.pos ||
    call.name.text === result.name.text ||
    [call, result].some(
      (x) =>
        known.has(x.name.text) ||
        writes.has(x.name.text) ||
        Object.hasOwn(Object.prototype, x.name.text),
    )
  )
    return;
  const scope = call.parent.parent.parent;
  if (scope === block) {
    if (handoff.length) return;
  } else {
    const arrow = scope.parent;
    if (
      !t.isArrowFunction(arrow) ||
      !t.isVariableDeclaration(arrow.parent) ||
      !t.isIdentifier(arrow.parent.name) ||
      arrow.parent.parent.parent.parent !== block ||
      !t.isVariableDeclarationList(arrow.parent.parent) ||
      !(arrow.parent.parent.flags & t.NodeFlags.Const) ||
      !callback ||
      callback.pos < arrow.end ||
      callback.end > result.pos ||
      c.symbol(callback) !== c.symbol(arrow.parent.name) ||
      handoff.length !== 2 ||
      !storage(c, d, handoff[0]!, handoff[1]!, call)
    )
      return;
  }
  return { d, call, result };
}

// Guidance only. Report positions of two distinct unexplained uses on a
// bound literal. No imports, project type lookup, evaluation or file reads.
export function objectMembers(t: Compiler, source: ts.SourceFile, checker: ts.TypeChecker) {
  try {
    const c = context(t, source, checker);
    if (!c) return;
    const line = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
    for (const d of c.candidates) {
      const finding = examine(c, d);
      if (finding)
        return {
          objectLine: line(d),
          callLine: line(finding.call),
          returnLine: line(finding.result),
        };
    }
  } catch {
    return;
  }
}
