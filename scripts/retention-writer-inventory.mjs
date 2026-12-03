import ts from 'typescript';
import { readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Recompute from current producers. Literal discovery is an inventory, not reference certification. */
export function retentionWriterInventory(root = process.cwd()) {
  const files = [];
  function walk(directory) {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'out', '.cache'].includes(item.name)) continue;
      const path = join(directory, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.name.endsWith('.ts') && !item.name.endsWith('.d.ts')) files.push(path);
    }
  }
  walk(join(root, 'packages'));
  walk(join(root, 'apps'));
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config;
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const checkerProgram = ts.createProgram(files, { ...parsed.options, noEmit: true });
  const checker = checkerProgram.getTypeChecker(),
    fileSet = new Set(files.map((path) => resolve(path)));
  const calls = [],
    wrappers = new Map(),
    rows = [];
  function strings(node) {
    if (!node) return [];
    const type = checker.getTypeAtLocation(node);
    return (type.isUnion() ? type.types : [type]).flatMap((member) =>
      member.isStringLiteral() ? [member.value] : [],
    );
  }
  function forwarded(node) {
    if (!node || !ts.isIdentifier(node)) return undefined;
    const parameter = checker.getSymbolAtLocation(node)?.declarations?.find(ts.isParameter);
    return (
      parameter && {
        declaration: parameter.parent,
        index: parameter.parent.parameters.indexOf(parameter),
      }
    );
  }
  function register(node) {
    const value = forwarded(node);
    if (value && !wrappers.has(value.declaration)) {
      wrappers.set(value.declaration, value.index);
      return true;
    }
    return false;
  }
  for (const source of checkerProgram.getSourceFiles()) {
    if (!fileSet.has(resolve(source.fileName))) continue;
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const method = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : undefined;
        const signature = checker.getResolvedSignature(node);
        const item = { node, source, method, signature };
        calls.push(item);
        if (method === 'appendEvent' && ts.isObjectLiteralExpression(node.arguments[0])) {
          item.event = node.arguments[0].properties.find(
            (property) =>
              ts.isPropertyAssignment(property) && property.name.getText(source) === 'type',
          )?.initializer;
          register(item.event);
        }
        if (['save', 'event', 'scheduledEvent'].includes(method)) {
          const index =
            signature
              ?.getParameters()
              .findIndex((parameter) => ['type', 'event'].includes(parameter.name)) ?? -1;
          if (index >= 0) {
            item.event = node.arguments[index];
            register(item.event);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  let changed;
  do {
    changed = false;
    for (const item of calls) {
      const index = wrappers.get(item.signature?.declaration);
      if (index === undefined) continue;
      item.event ??= item.node.arguments[index];
      if (register(item.event)) changed = true;
    }
  } while (changed);
  for (const item of calls) {
    const { node, source, method } = item;
    const argument =
      item.event ??
      (method === 'putRecord' || method === 'putReceipt' ? node.arguments[0] : undefined);
    if (!argument) continue;
    const position = source.getLineAndCharacterOfPosition(node.getStart());
    rows.push({
      file: relative(root, source.fileName).replaceAll('\\', '/'),
      line: position.line + 1,
      method: method ?? node.expression.getText(source),
      event: !!item.event,
      expression: argument.getText(source),
      values: strings(argument),
      forwardedParameter: !!forwarded(argument),
    });
  }
  const events = [...new Set(rows.filter((row) => row.event).flatMap((row) => row.values))].sort();
  return {
    files: files.length,
    events,
    rows,
    unresolvedEvents: rows.filter((row) => row.event && !row.values.length),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const inventory = retentionWriterInventory();
  writeFileSync(
    process.argv[2] ??
      'research/lifecycle-architecture-audit-20261110/retention-event-current-writers.json',
    JSON.stringify(inventory, null, 2) + '\n',
  );
  console.log(
    JSON.stringify({
      files: inventory.files,
      events: inventory.events.length,
      unresolvedEvents: inventory.unresolvedEvents.length,
    }),
  );
}
