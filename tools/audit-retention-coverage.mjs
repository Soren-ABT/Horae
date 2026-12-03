import ts from 'typescript';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
const root = resolve('.'),
  output = join(root, 'research/lifecycle-architecture-audit-20261110');
const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile),
  parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root),
  program = ts.createProgram(parsed.fileNames, parsed.options),
  checker = program.getTypeChecker();
const unresolved = [],
  stack = new Set(),
  cache = new Map();
const plain = (node) => {
  while (
    node &&
    (ts.isAsExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node))
  )
    node = node.expression;
  return node;
};
function declaration(node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol?.valueDeclaration ?? symbol?.declarations?.find(ts.isVariableDeclaration);
}
function keyName(node) {
  return ts.isStringLiteral(node) || ts.isIdentifier(node) ? node.text : undefined;
}
function variable(node, mode) {
  const item = declaration(node);
  if (!item || !ts.isVariableDeclaration(item) || !item.initializer)
    throw new Error(`UNRESOLVED_VARIABLE:${node.getText()}`);
  const key = item.getSourceFile().fileName + ':' + item.pos + ':' + mode;
  if (cache.has(key)) return cache.get(key);
  if (stack.has(key)) throw new Error(`CYCLIC_CONSTANT:${node.getText()}`);
  stack.add(key);
  let value = mode === 'keys' ? objectKeys(item.initializer) : values(item.initializer);
  if (mode === 'keys') {
    function visit(child) {
      if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = plain(child.left);
        if (
          ts.isElementAccessExpression(left) &&
          declaration(left.expression) === item &&
          ts.isStringLiteral(left.argumentExpression)
        )
          value.push(left.argumentExpression.text);
      }
      ts.forEachChild(child, visit);
    }
    visit(item.getSourceFile());
  }
  stack.delete(key);
  cache.set(key, value);
  return value;
}
function objectKeys(input) {
  const node = plain(input);
  if (ts.isIdentifier(node)) return variable(node, 'keys');
  if (ts.isObjectLiteralExpression(node))
    return node.properties.flatMap((property) => {
      if (ts.isSpreadAssignment(property)) return objectKeys(property.expression);
      const name = property.name && keyName(property.name);
      if (!name) throw new Error(`UNRESOLVED_OBJECT_KEY:${property.getText().slice(0, 80)}`);
      return [name];
    });
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.fromEntries') {
    const entries = plain(node.arguments[0]);
    if (
      ts.isCallExpression(entries) &&
      ts.isPropertyAccessExpression(entries.expression) &&
      entries.expression.name.text === 'map'
    ) {
      const callback = entries.arguments[0],
        body = callback && plain(callback.body);
      if (
        !callback ||
        !ts.isArrowFunction(callback) ||
        !ts.isArrayLiteralExpression(body) ||
        body.elements[0].getText() !== callback.parameters[0].name.getText()
      )
        throw new Error('UNAUDITED_MAP_KEY_TRANSFORM');
      return values(entries.expression.expression);
    }
  }
  throw new Error(`UNSUPPORTED_KEY_EXPRESSION:${node.getText().slice(0, 100)}`);
}
function values(input) {
  const node = plain(input);
  if (ts.isStringLiteral(node)) return [node.text];
  if (ts.isIdentifier(node)) return variable(node, 'values');
  if (ts.isArrayLiteralExpression(node))
    return node.elements.flatMap((item) =>
      values(ts.isSpreadElement(item) ? item.expression : item),
    );
  if (ts.isCallExpression(node)) {
    if (node.expression.getText() === 'Object.freeze') return values(node.arguments[0]);
    if (node.expression.getText() === 'Object.keys') return objectKeys(node.arguments[0]);
  }
  throw new Error(`UNSUPPORTED_VALUE_EXPRESSION:${node.getText().slice(0, 100)}`);
}
const groups = [];
for (const source of program
  .getSourceFiles()
  .filter((file) => /[\\/]packages[\\/]kernel[\\/]src[\\/]retention-/.test(file.fileName))) {
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text.endsWith('RECORD_KINDS')
    ) {
      try {
        const kinds = [...new Set(variable(node.name, 'values'))].sort();
        const children = [];
        function inspect(child) {
          if (
            ts.isIdentifier(child) &&
            child.text.endsWith('RECORD_KINDS') &&
            child.text !== node.name.text
          )
            children.push(child.text);
          ts.forEachChild(child, inspect);
        }
        inspect(node.initializer);
        groups.push({
          name: node.name.text,
          file: relative(root, source.fileName).replaceAll('\\', '/'),
          children,
          kinds,
        });
      } catch (error) {
        unresolved.push({ name: node.name.text, file: source.fileName, error: String(error) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
const byName = new Map(groups.map((group) => [group.name, group]));
const facadeGroups = [
  'USER_RETENTION_RECORD_KINDS',
  'EXECUTION_RECORD_KINDS',
  'EVALUATION_RECORD_KINDS',
];
const covered = new Set(facadeGroups.flatMap((name) => byName.get(name)?.kinds ?? []));
const baselineInventory = JSON.parse(
  readFileSync(join(output, 'retention-execution-write-inventory.json'), 'utf8'),
);
// Refresh writers from this exact source tree; a stale prior JSON is never the coverage denominator.
const writerRows = [];
const local = root.replaceAll('\\', '/') + '/';
function literalKinds(type) {
  if (type.isStringLiteral()) return [type.value];
  return type.isUnion() ? type.types.flatMap(literalKinds) : [];
}
for (const source of program
  .getSourceFiles()
  .filter(
    (file) =>
      !file.isDeclarationFile &&
      file.fileName.replaceAll('\\', '/').startsWith(local) &&
      !file.fileName.includes('node_modules') &&
      /[\\/](apps|packages)[\\/]/.test(file.fileName),
  )) {
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'putRecord' &&
      node.arguments.length >= 3
    ) {
      const argument = node.arguments[0];
      writerRows.push({
        file: relative(root, source.fileName).replaceAll('\\', '/'),
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        expression: argument.getText(source),
        kinds: literalKinds(checker.getTypeAtLocation(argument)),
        payload: node.arguments[2].getText(source),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
const inventory = { kinds: [...new Set(writerRows.flatMap((row) => row.kinds))].sort() };
const dynamicWriters = [
  {
    source: 'packages/kernel/src/memory-publication.ts',
    helper: 'commitMemoryPublication/acceptMemoryPublication',
    expressions: [
      "kind = target === 'PROJECT' ? 'project-memory' : 'personal-memory'",
      "kind + '-version'",
      "kind + '-proposal'",
    ],
    kinds: [
      'project-memory',
      'personal-memory',
      'project-memory-version',
      'personal-memory-version',
      'project-memory-proposal',
      'personal-memory-proposal',
    ],
  },
  {
    source: 'packages/kernel/src/memory-policy-evolution.ts',
    helper: 'retain(entry, phase)',
    expressions: [
      "profileDevelopment -> retain(..., 'DEVELOPMENT')",
      "archive -> retain(..., 'CONFIRMATION')",
      "'memory-policy-profile-' + phase",
    ],
    kinds: ['memory-policy-profile-DEVELOPMENT', 'memory-policy-profile-CONFIRMATION'],
  },
  {
    source: 'packages/kernel/src/attachment-intake-state.ts',
    helper: 'immutable(kind,key,value)',
    expressions: ['publish -> immutable(...)'],
    kinds: ['prepared-attachment', 'attachment-collection', 'attachment-generation-index'],
  },
  {
    source: 'packages/kernel/src/runtime-evaluation.ts',
    helper: 'importTrial terminal record loop',
    expressions: ["for (const kind of ['evaluation-trial-terminal','evaluation-trial-closed'])"],
    kinds: ['evaluation-trial-terminal', 'evaluation-trial-closed'],
  },
];
const dynamicKinds = [...new Set(dynamicWriters.flatMap((writer) => writer.kinds))].sort();
const actualKinds = [...new Set([...inventory.kinds, ...dynamicKinds])].sort();
const overlaps = [];
const leaves = groups.filter((group) => group.children.length === 0);
for (const kind of covered) {
  const owners = leaves.filter((group) => group.kinds.includes(kind));
  if (owners.length > 1)
    overlaps.push({
      kind,
      owners: owners.map((group) => ({ group: group.name, file: group.file })),
    });
}
const hash = (file) => ({
  file,
  sha256: createHash('sha256')
    .update(readFileSync(join(root, file)))
    .digest('hex'),
});
const result = {
  recordedAt: new Date().toISOString(),
  mode: 'Read-only TypeScript AST constant evaluation; no source import, test, build or database open.',
  summary: {
    staticWriterKinds: inventory.kinds.length,
    concreteDynamicKinds: dynamicKinds.length,
    dynamicAdditionalToStatic: dynamicKinds.filter((kind) => !inventory.kinds.includes(kind))
      .length,
    actualKinds: actualKinds.length,
    declaredFacadeKinds: covered.size,
  },
  staticWriterRefresh: {
    baselineStaticKindCount: baselineInventory.kinds.length,
    currentStaticKindCount: inventory.kinds.length,
    sourceFiles: [...new Set(writerRows.map((row) => row.file))].map(hash),
    rows: writerRows,
    unresolvedDynamicWriterRows: writerRows.filter((row) => row.kinds.length === 0),
  },
  missing: actualKinds.filter((kind) => !covered.has(kind)),
  declaredWithoutStaticWriter: [...covered].filter((kind) => !actualKinds.includes(kind)).sort(),
  overlaps,
  unresolved,
  groups,
  dynamicWriters,
  passThrough: [
    'evaluation-evidence.ts withEvaluationEvidence copies the existing snapshot records r.kind; it does not create a new namespace. Unknown imported historical kinds remain blocked.',
    'evaluation-import.ts imports existing portable records after conflict checks; it does not establish arbitrary kind completeness.',
  ],
  limitations: [
    'Declared coverage is not proof that every variant passes its schema or that every nested address is complete.',
    'Existing static writer inventory contains bounded literal checker types; manually audited dynamic helpers are listed separately, preserving uppercase concrete kinds.',
  ],
  files: [
    ...new Set([
      ...groups.map((group) => group.file),
      ...dynamicWriters.map((writer) => writer.source),
    ]),
  ].map(hash),
};
writeFileSync(
  join(output, 'retention-coverage-independent.json'),
  JSON.stringify(result, null, 2) + '\n',
);
process.stdout.write(
  JSON.stringify({
    summary: result.summary,
    missing: result.missing,
    overlaps: result.overlaps,
    unresolved,
  }) + '\n',
);
