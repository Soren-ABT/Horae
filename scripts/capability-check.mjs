#!/usr/bin/env node
/** Inspect the source registrations used by the invoked capability or desktop method. */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createServer } from 'vite';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: pnpm capability:check [--all] [capabilityId | desktopIpcMethod ...]');
  process.exit(0);
}
const unknownOption = args.find((arg) => arg.startsWith('-') && arg !== '--all');
if (unknownOption) {
  console.error(`Unknown option ${unknownOption}`);
  process.exit(1);
}

// These execution capabilities guard kernel operations outside the model call-envelope registry.
const operationOwners = new Map([
  ['host.exec', 'packages/kernel/src/engine.ts'],
  ['net.fetch', 'packages/kernel/src/net-operations.ts'],
  ['model.generate', 'packages/kernel/src/model-request-preparation.ts'],
  ['fixture.produce', 'packages/kernel/src/fixture-runner.ts'],
]);
const desktopSurfaces = new Map([
  ['change.review', ['listChangeSets', 'getRevisionFile', 'revertChangeSet']],
  ['activity.read', ['listActivity']],
  ['storage.inspect', ['getStorageBreakdown']],
]);

function guardsOperation(path, id) {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  function visit(node) {
    if (ts.isStringLiteral(node) && node.text === id) {
      const parent = node.parent;
      if (ts.isPropertyAssignment(parent) && parent.name.getText(source) === 'capability')
        return true;
      if (
        ts.isCallExpression(parent) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        parent.expression.name.text === 'includes' &&
        parent.expression.expression.getText(source).endsWith('allowedCapabilities')
      )
        return true;
    }
    return ts.forEachChild(node, visit);
  }
  return Boolean(visit(source));
}

const vite = await createServer({
  configFile: false,
  appType: 'custom',
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const [{ CAPABILITIES, findCapability }, { toolDefinition }, { desktopIpcInventory }] =
    await Promise.all([
      vite.ssrLoadModule('/packages/contracts/src/capabilities.ts'),
      vite.ssrLoadModule('/packages/kernel/src/tool-registry.ts'),
      vite.ssrLoadModule('/scripts/desktop-ipc-inventory.ts'),
    ]);
  const ipc = desktopIpcInventory();
  function route(method) {
    const control = ipc.controlRoute(method);
    const missing = [];
    if (!ipc.schema.includes(method)) missing.push('IPC schema');
    if (!ipc.preload.includes(method)) missing.push('preload invocation');
    if (!ipc.main.includes(method)) missing.push('main handler');
    if (!control.registered) missing.push('controller method');
    if (control.wire && !ipc.endpoints.has(control.wire)) missing.push(`endpoint ${control.wire}`);
    return {
      ok: !missing.length,
      detail: missing.length
        ? `${method} missing ${missing.join(', ')}`
        : `${method} -> ${control.native ? 'native handler' : (control.wire ?? control.key)}`,
    };
  }
  const ids = new Set(args.filter((arg) => arg !== '--all'));
  if (!args.length || args.includes('--all'))
    for (const capability of CAPABILITIES) ids.add(capability.id);
  for (const id of ids) {
    const capability = findCapability(id);
    let paths;
    if (!capability) paths = [route(id)];
    else if (capability.surfaces.includes('tool')) {
      const owner = operationOwners.get(id);
      paths = owner
        ? [{ ok: guardsOperation(owner, id), detail: `kernel operation in ${owner}` }]
        : [{ ok: Boolean(toolDefinition(id)), detail: 'model tool schema and kernel registry' }];
    } else {
      const methods = desktopSurfaces.get(id);
      paths = methods?.map(route) ?? [
        { ok: false, detail: 'no registered desktop method for this capability' },
      ];
    }
    const ok = paths.every((path) => path.ok);
    if (!ok) process.exitCode = 1;
    console.log(`${ok ? 'OK' : 'MISS'} ${id}  ${paths.map((path) => path.detail).join(' | ')}`);
  }
} finally {
  await vite.close();
}
