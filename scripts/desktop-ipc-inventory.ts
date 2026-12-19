import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';

const root = process.cwd();
const read = (relative: string): string => readFileSync(join(root, relative), 'utf8');

const PRELOAD = 'apps/desktop/src/preload/index.ts';
const CONTROL = 'packages/control/src/index.ts';
const BACKEND_TASKS = 'packages/control/src/backend-tasks.ts';
const INTEGRATIONS = 'packages/control/src/integration-controller.ts';

/** Methods that never cross the control pipe: windows, dialogs, settings, shell. */
const NATIVE_ONLY = new Set([
  'windowEdit',
  'windowZoom',
  'windowChrome',
  'copyText',
  'openExternalUrl',
  'importNavigationProjectRoot',
  'closeWindow',
  'pickHostExecRoot',
  'exportArtifact',
  'shutdownAndExit',
  'getSettings',
  'exportSettings',
  'resetSettings',
  'patchSettings',
  'appInfo',
  'desktopUpdate',
  'storageUsage',
  'openDataDirectory',
  'clearCache',
  'notificationSupport',
  'showNotification',
  'sideBrowser',
  'browserWorkspace',
  'browserPage',
  'terminalSession',
  'documentWorkbench',
  'getWorkspaceDiagnostics',
]);

/** Historic aliases where the controller key differs from the IPC method. */
const CONTROL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  prepareDroppedAttachments: 'prepareAttachments',
  exportTaskDiagnostics: 'taskDiagnostics',
  hostExecCancel: 'cancelHostExec',
  userSchedule: 'getUserSchedule',
  userCreateSchedule: 'createUserSchedule',
  userCancelSchedule: 'cancelUserSchedule',
});

function literals(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map((match) => match[1]!);
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function mainMethods(): string[] {
  const directory = join(root, 'apps/desktop/src/main');
  const tables = readdirSync(directory).filter((name) => /^ipc-.+\.ts$/.test(name));
  const methods: string[] = [];
  for (const name of tables) {
    const source = ts.createSourceFile(
      name,
      read(join('apps/desktop/src/main', name)),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const factory of source.statements) {
      if (
        !ts.isFunctionDeclaration(factory) ||
        !factory.type ||
        !ts.isTypeReferenceNode(factory.type) ||
        factory.type.typeName.getText(source) !== 'MainHandlers'
      )
        continue;
      for (const statement of factory.body?.statements ?? []) {
        if (
          !ts.isReturnStatement(statement) ||
          !statement.expression ||
          !ts.isObjectLiteralExpression(statement.expression)
        )
          continue;
        for (const property of statement.expression.properties) {
          if (
            property.name &&
            (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
          )
            methods.push(property.name.text);
        }
      }
    }
  }
  return sorted(methods);
}

function preloadMethods(): string[] {
  // `\s*` so Prettier wrapping a long call across lines does not hide it from parity.
  return sorted(
    literals(read(PRELOAD), /invoke\(\s*'([^']+)'/g).filter((method) => method !== 'horae:invoke'),
  );
}

function controllerMethods(): Map<string, string | null> {
  const methods = new Map<string, string | null>();
  for (const [file, factoryName, transportName] of [
    [CONTROL, 'createDesktopController', 'transport'],
    [CONTROL, 'userInboxApi', 'transport'],
    [BACKEND_TASKS, 'backendTasks', 'transport'],
    [INTEGRATIONS, 'integrationController', 'port'],
  ] as const) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const factory = source.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === factoryName,
    );
    if (!factory?.body) throw new Error(`Controller factory missing: ${factoryName}`);
    for (const statement of factory.body.statements) {
      if (
        !ts.isReturnStatement(statement) ||
        !statement.expression ||
        !ts.isObjectLiteralExpression(statement.expression)
      )
        continue;
      for (const property of statement.expression.properties) {
        if (
          !property.name ||
          !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        )
          continue;
        let wire: string | null = null;
        function visit(node: ts.Node) {
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText(source) === transportName &&
            node.expression.name.text === 'request'
          ) {
            const method = node.arguments[0];
            if (method && ts.isStringLiteral(method)) wire = method.text;
          }
          ts.forEachChild(node, visit);
        }
        visit(property);
        methods.set(property.name.text, wire);
      }
    }
  }
  return methods;
}

/** Production schema, typed main handlers, preload invocations and controller registrations. */
export function desktopIpcInventory() {
  const schema = sorted(
    DesktopCallSchema.options.flatMap((option) => {
      const method = option.shape.method;
      return method.type === 'enum' ? method.options : [...method.values];
    }),
  );
  const main = mainMethods(),
    preload = preloadMethods(),
    controllers = controllerMethods();
  function controlRoute(method: string) {
    if (NATIVE_ONLY.has(method)) return { native: true, registered: true, key: method, wire: null };
    const key = CONTROL_ALIASES[method] ?? method;
    return {
      native: false,
      registered: controllers.has(key),
      key,
      wire: controllers.get(key) ?? null,
    };
  }
  const endpoints = new Set<string>();
  const folder = 'packages/control/src/endpoints';
  for (const name of readdirSync(join(root, folder)).filter((name) => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(
      name,
      read(join(folder, name)),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node: ts.Node) {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isStringLiteral(node.name) &&
        node.name.text.startsWith('desktop.')
      )
        endpoints.add(node.name.text);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { schema, main, preload, controlRoute, endpoints };
}
