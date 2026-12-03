import fs from 'node:fs';
import path from 'node:path';
import { isBuiltin } from 'node:module';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** AST-based ownership checks. Baseline exceptions are exact edges, not directory ignores. */
export function analyzeModule(source, file) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const imports = [];
  const requireNames = new Set(['require']);
  let maxFunction = 0;
  const add = (node) => {
    if (node && ts.isStringLiteral(node)) imports.push(node.text);
  };
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === 'createRequire'
    )
      requireNames.add(node.name.text);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add(node.argument.literal);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && requireNames.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          requireNames.has(callee.expression.text) &&
          callee.name.text === 'resolve' &&
          node.arguments.length === 1)
      )
        add(node.arguments[0]);
    }
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)) &&
      node.body
    ) {
      maxFunction = Math.max(
        maxFunction,
        ast.getLineAndCharacterOfPosition(node.end).line -
          ast.getLineAndCharacterOfPosition(node.getStart(ast)).line +
          1,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return {
    imports: [...new Set(imports)],
    maxFunction,
    lines: source.split('\n').length - Number(source.endsWith('\n')),
  };
}

const allowed = {
  contracts: [],
  storage: ['contracts'],
  host: ['contracts'],
  providers: ['contracts'],
  projects: ['contracts', 'storage', 'host'],
  workspaces: ['contracts', 'storage', 'projects'],
  execution: ['contracts', 'storage', 'projects', 'workspaces'],
  documents: ['contracts', 'storage', 'host', 'projects'],
  knowledge: ['contracts', 'storage', 'projects'],
};
export function forbiddenDependency(from, to) {
  const source = /^packages\/([^/]+)\//.exec(from)?.[1];
  const target = /^packages\/([^/]+)\//.exec(to)?.[1];
  if (source && Object.hasOwn(allowed, source)) {
    if (to.startsWith('apps/')) return true;
    if (target && source !== target && !allowed[source].includes(target)) return true;
  }
  if (from.startsWith('packages/') && to.startsWith('apps/')) return true;
  if (from.startsWith('apps/desktop/src/renderer/')) {
    if (target && target !== 'contracts') return true;
    if (/^apps\/desktop\/src\/(main|preload)\//.test(to)) return true;
  }
  return false;
}

/** Return the directly imported package. A resolver with explicit search paths belongs to that other package. */
export function importedPackage(from, specifier) {
  if (isBuiltin(specifier)) return null;
  if (!specifier.startsWith('.'))
    return specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  const owner = from.split('/').slice(0, 2).join('/');
  const targetOwner = /^(?:apps|packages)\/([^/]+)\//.exec(target);
  return targetOwner && targetOwner[0] !== `${owner}/` ? `@horae/${targetOwner[1]}` : null;
}

function main() {
  const root = process.cwd();
  const baselinePath = path.join(root, 'scripts/architecture-baseline.json');
  const files = [];
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (
        ['node_modules', 'out', 'dist', 'vendor', 'target'].includes(entry.name) ||
        entry.isSymbolicLink()
      )
        continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|tsx)$/.test(file)) files.push(file);
    }
  }
  walk(path.join(root, 'packages'));
  walk(path.join(root, 'apps'));
  const shapes = {},
    edges = new Set();
  const rootManifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const versions = { ...rootManifest.dependencies, ...rootManifest.devDependencies };
  const manifests = new Map();
  const dependencyFailures = new Set();
  for (const file of files) {
    const from = path.relative(root, file).replaceAll('\\', '/');
    const owner = from.split('/').slice(0, 2).join('/');
    if (!manifests.has(owner)) {
      const manifestPath = path.join(root, owner, 'package.json');
      const manifest = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        : {};
      manifests.set(owner, {
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.optionalDependencies,
        ...manifest.peerDependencies,
      });
      if (manifest.name !== `@horae/${owner.split('/')[1]}`)
        dependencyFailures.add(`${owner}: missing or incorrect workspace manifest`);
    }
    const info = analyzeModule(fs.readFileSync(file, 'utf8'), from);
    shapes[from] = {
      lines: Math.max(800, info.lines),
      maxFunction: Math.max(150, info.maxFunction),
    };
    for (const specifier of info.imports) {
      const dep = importedPackage(from, specifier);
      if (dep) {
        const version = manifests.get(owner)[dep];
        const expected = dep.startsWith('@horae/') ? 'workspace:*' : versions[dep];
        if (!version || !expected || version !== expected)
          dependencyFailures.add(
            `${owner}: ${dep} must be declared at ${expected ?? 'a pinned root version'}`,
          );
      }
      if (!specifier.startsWith('.')) continue;
      const to = path
        .relative(root, path.resolve(path.dirname(file), specifier))
        .replaceAll('\\', '/');
      if (forbiddenDependency(from, to)) edges.add(`${from} -> ${to}`);
    }
  }
  if (process.argv.includes('--write-baseline')) {
    fs.writeFileSync(
      baselinePath,
      JSON.stringify(
        {
          version: 1,
          note: 'L0 validated working tree; exact dependency exceptions and per-file ceilings only decrease during migration.',
          exceptions: [...edges].sort(),
          shapes,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(
      `architecture baseline: ${files.length} files, ${edges.size} existing dependency exceptions`,
    );
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const failures = [
    ...dependencyFailures,
    ...[...edges].filter((edge) => !baseline.exceptions.includes(edge)),
  ];
  for (const [file, actual] of Object.entries(shapes)) {
    const budget = baseline.shapes[file] ?? { lines: 800, maxFunction: 150 };
    if (actual.lines > budget.lines)
      failures.push(`${file}: lines ${actual.lines} > ${budget.lines}`);
    if (actual.maxFunction > budget.maxFunction)
      failures.push(`${file}: function ${actual.maxFunction} > ${budget.maxFunction}`);
  }
  console.log(
    `architecture: ${files.length} files, ${edges.size} existing dependency exceptions, ${failures.length} new violations`,
  );
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main();
