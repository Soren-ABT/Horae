import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, basename, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ReleaseChannelSchema,
  ReleasePlatformSchema,
  ReleaseVersionSchema,
} from '../dist/packages/contracts/src/desktop-update.js';
import { releaseFeedConfig } from '../dist/packages/control/src/release-manifest.js';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({
  options: {
    unpacked: { type: 'boolean' },
    release: { type: 'boolean' },
    version: { type: 'string' },
    channel: { type: 'string' },
  },
});
const { unpacked, release } = values;
const platform = ReleasePlatformSchema.parse(`${process.platform}-${process.arch}`);
const windows = platform === 'win32-x64';
const mac = platform === 'darwin-arm64';
const app = JSON.parse(readFileSync(join(workspace, 'apps/desktop/package.json'), 'utf8'));
const version = ReleaseVersionSchema.parse(values.version ?? app.version);
const channel = ReleaseChannelSchema.parse(values.channel ?? 'stable');
if (release && ((channel === 'stable') !== !version.includes('-') || unpacked))
  throw new Error(
    'A signed release requires a complete package and a version matching its channel.',
  );
let feed;
if (release) {
  const readConfig = process.env.HORAE_RELEASE_FEED_FILE;
  if (!readConfig)
    throw new Error('Set HORAE_RELEASE_FEED_FILE to the trusted release feed configuration.');
  feed = releaseFeedConfig(JSON.parse(readFileSync(readConfig, 'utf8')));
  if (feed.channel !== channel || (windows && !feed.windowsPublisher))
    throw new Error(
      'The release feed configuration must match the selected channel and publisher.',
    );
  if (
    mac &&
    !(process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER) &&
    !(
      process.env.APPLE_ID &&
      process.env.APPLE_APP_SPECIFIC_PASSWORD &&
      process.env.APPLE_TEAM_ID
    ) &&
    !process.env.APPLE_KEYCHAIN_PROFILE
  )
    throw new Error('Apple notarization credentials are required for a macOS release.');
}

const cache = join(workspace, '.cache');
const output =
  windows && !release && !values.version
    ? join(cache, 'windows-release')
    : join(cache, 'desktop-release', platform, version);
const nodeVersion = readFileSync(join(workspace, '.node-version'), 'utf8').trim();
const nodeName = windows ? 'node.exe' : 'node';
const node =
  process.env.HORAE_PACKAGE_NODE ??
  (windows
    ? join(workspace, '.tools', `node-v${nodeVersion}-win-x64`, nodeName)
    : process.execPath);
const runtimeManifest = windows ? 'windows-runtime.json' : 'desktop-runtime.json';
const electron = JSON.parse(
  readFileSync(join(workspace, 'node_modules/electron/package.json'), 'utf8'),
);
const helpers = windows
  ? [
      'native/host/target/release/horae-host.exe',
      'native/host/target/documents-v1/release/horae-host.exe',
    ]
  : [];
const entryPoints = [
  'dist/apps/cli/src/main.js',
  'dist/apps/daemon/src/main.js',
  'dist/packages/kernel/src/worker.js',
  'dist/packages/documents/src/child.js',
  'dist/packages/documents/src/winrt-ocr-child.js',
  ...helpers,
];

function verifyFiles(base, files) {
  for (const file of files) {
    const path = join(base, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile())
      throw new Error(`Missing package input ${path}`);
  }
}

function indexInstalledChildren(dependencies, index = new Map()) {
  for (const pkg of Object.values(dependencies)) {
    const children = { ...pkg.dependencies, ...pkg.optionalDependencies };
    if (!Object.keys(children).length) continue;
    index.set(pkg.path, { ...index.get(pkg.path), ...children });
    indexInstalledChildren(children, index);
  }
  return index;
}

function copyProductionPackages(dependencies, destination, indexedChildren, inherited = new Map()) {
  const visible = new Map(inherited);
  for (const [name, pkg] of Object.entries(dependencies)) visible.set(name, pkg.path);
  const installedModules = realpathSync(join(workspace, 'node_modules'));
  for (const [name, pkg] of Object.entries(dependencies)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name))
      throw new Error(`Invalid package name ${name}`);
    if (inherited.get(name) === pkg.path) continue;
    const source = realpathSync(pkg.path);
    const path = relative(installedModules, source);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path))
      throw new Error(`Production package is outside the installed dependency tree: ${name}`);
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    if (manifest.name !== pkg.from || manifest.version !== pkg.version)
      throw new Error(`Installed dependency does not match the pnpm lockfile: ${name}`);
    const target = join(destination, name);
    cpSync(source, target, { recursive: true, dereference: true });
    // pnpm emits a repeated package as a reference to the same installed path.
    // Optional binaries for other systems still need to be skipped.
    const recorded = indexedChildren.get(pkg.path) ?? {};
    if (pkg.dedupedDependenciesCount > 0 && !Object.keys(recorded).length)
      throw new Error(`Installed dependency tree omitted the children of ${name}`);
    const children = Object.fromEntries(
      Object.entries(recorded).filter(
        ([child, dependency]) =>
          !Object.hasOwn(manifest.optionalDependencies ?? {}, child) ||
          existsSync(join(dependency.path, 'package.json')),
      ),
    );
    if (Object.keys(children).length)
      copyProductionPackages(children, join(target, 'node_modules'), indexedChildren, visible);
  }
}

function stageRuntime(directory) {
  const pnpm = process.env.npm_execpath;
  if (!pnpm) throw new Error('Run this packaging script through pnpm.');
  const [tree] = JSON.parse(
    execFileSync(
      node,
      [pnpm, '--filter', 'horae', 'list', '--prod', '--depth', 'Infinity', '--json'],
      {
        cwd: workspace,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      },
    ),
  );
  if (tree?.name !== 'horae' || !tree.dependencies)
    throw new Error('Install the workspace dependencies before building Horae.');
  copyProductionPackages(
    tree.dependencies,
    join(directory, 'node_modules'),
    indexInstalledChildren(tree.dependencies),
  );
  for (const tree of ['dist/apps/cli', 'dist/apps/daemon', 'dist/packages'])
    cpSync(join(workspace, tree), join(directory, tree), {
      recursive: true,
      filter: (path) => !path.endsWith('.js.map'),
    });
  for (const file of helpers) {
    const target = join(directory, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(workspace, file), target);
  }
  mkdirSync(join(directory, 'node'));
  cpSync(join(workspace, 'apps/desktop/out/tex'), join(directory, 'tex'), { recursive: true });
  cpSync(node, join(directory, 'node', nodeName));
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const files = Object.fromEntries(
    [...entryPoints, 'node/' + nodeName, 'tex/' + (windows ? 'tectonic.exe' : 'tectonic')].map(
      (file) => [
        file,
        createHash('sha256')
          .update(readFileSync(join(directory, file)))
          .digest('hex'),
      ],
    ),
  );
  writeFileSync(
    join(directory, runtimeManifest),
    JSON.stringify(
      {
        version: 1,
        appVersion: version,
        platform: process.platform,
        arch: process.arch,
        nodeVersion,
        electronVersion: electron.version,
        files,
      },
      null,
      2,
    ) + '\n',
  );
  if (feed) {
    const { key: _key, ...config } = feed;
    writeFileSync(join(directory, 'horae-release.json'), JSON.stringify(config) + '\n');
    writeFileSync(
      join(directory, 'horae-updater.yml'),
      JSON.stringify({
        provider: 'generic',
        url: config.origin,
        updaterCacheDirName: 'horae-updater',
        ...(windows && { publisherName: [config.windowsPublisher] }),
      }) + '\n',
    );
  }
}

verifyFiles(workspace, [
  ...entryPoints,
  'apps/desktop/out/main/index.js',
  'apps/desktop/out/preload/index.cjs',
  'apps/desktop/out/renderer/index.html',
  'apps/desktop/out/renderer/preview/index.html',
  'apps/desktop/out/tex/' + (windows ? 'tectonic.exe' : 'tectonic'),
  windows
    ? 'node_modules/electron/dist/electron.exe'
    : mac
      ? 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
      : 'node_modules/electron/dist/electron',
  'node_modules/electron-builder/cli.js',
]);
if (
  execFileSync(node, ['--version'], { encoding: 'utf8', windowsHide: true }).trim() !==
  `v${nodeVersion}`
)
  throw new Error('The bundled Node executable does not match .node-version.');

mkdirSync(cache, { recursive: true });
const stage = mkdtempSync(join(cache, 'horae-desktop-stage-'));
try {
  stageRuntime(stage);
  const config = join(stage, 'electron-builder.json');
  writeFileSync(
    config,
    JSON.stringify(
      {
        appId: 'app.horae.desktop',
        productName: 'Horae',
        extraMetadata: { name: 'horae', productName: 'Horae', version },
        directories: { app: 'apps/desktop', output },
        electronVersion: electron.version,
        electronDist: join(workspace, 'node_modules/electron/dist'),
        files: ['out/**/*', '!out/tex/**/*', '!**/node_modules/**', '!**/*.map'],
        extraResources: [
          { from: join(workspace, 'apps/desktop/browser-assets'), to: 'browser-assets' },
          {
            from: stage,
            to: '.',
            filter: [
              'dist/**/*',
              'native/**/*',
              'tex/**/*',
              'node/**/*',
              'package.json',
              runtimeManifest,
              ...(feed ? ['horae-release.json', 'horae-updater.yml'] : []),
            ],
          },
          { from: join(stage, 'node_modules'), to: 'node_modules' },
        ],
        npmRebuild: false,
        forceCodeSigning: !!release && (windows || mac),
        win: {
          target: 'nsis',
          signAndEditExecutable: !!release,
          ...(feed?.windowsPublisher && {
            signtoolOptions: { publisherName: feed.windowsPublisher },
          }),
        },
        nsis: {
          artifactName: 'Horae-Setup-${version}-${arch}.${ext}',
          oneClick: false,
          perMachine: false,
          allowElevation: false,
          allowToChangeInstallationDirectory: true,
          deleteAppDataOnUninstall: false,
          runAfterFinish: false,
        },
        mac: {
          target: ['dmg', 'zip'],
          notarize: !!release,
          hardenedRuntime: true,
          artifactName: 'Horae-${version}-${arch}.${ext}',
        },
        dmg: { sign: !!release },
        linux: {
          target: 'AppImage',
          category: 'Development',
          executableName: 'horae',
          artifactName: 'Horae-${version}-x64.${ext}',
        },
      },
      null,
      2,
    ),
  );
  execFileSync(
    node,
    [
      join(workspace, 'node_modules/electron-builder/cli.js'),
      windows ? '--win' : mac ? '--mac' : '--linux',
      process.arch === 'arm64' ? '--arm64' : '--x64',
      '--publish',
      'never',
      '--config',
      config,
      ...(unpacked ? ['--dir'] : []),
    ],
    {
      cwd: workspace,
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, ELECTRON_BUILDER_CACHE: join(cache, 'electron-builder') },
    },
  );
  const resources = join(
    output,
    windows
      ? 'win-unpacked/resources'
      : mac
        ? 'mac-arm64/Horae.app/Contents/Resources'
        : 'linux-unpacked/resources',
  );
  verifyFiles(resources, [
    'app.asar',
    ...entryPoints,
    'node/' + nodeName,
    'tex/' + (windows ? 'tectonic.exe' : 'tectonic'),
    'node_modules/zod/package.json',
    'node_modules/@xmldom/xmldom/package.json',
    'dist/packages/knowledge/resources/ieee-skills.json',
    'dist/packages/knowledge/resources/LICENSE.ieee-skills',
    'dist/packages/notices/LICENSE',
    'dist/packages/notices/NOTICE',
    'dist/packages/notices/THIRD_PARTY_NOTICES.md',
    'dist/packages/notices/LICENSE.moby-profiles',
    'dist/packages/kernel/agent-defaults/AGENTS.md',
    'dist/packages/kernel/agent-defaults/Horae-AgentMD.md',
    `node_modules/better-sqlite3/prebuilds/${platform}.node`,
    ...(windows
      ? [
          'node_modules/node-pty/prebuilds/win32-x64/conpty.node',
          'node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node',
          'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll',
          'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
        ]
      : []),
    'node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm',
    'node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-bash.wasm',
    'node_modules/pyright/langserver.index.js',
    'node_modules/vscode-jsonrpc/node.js',
    'node_modules/electron-updater/package.json',
    ...(feed ? ['horae-release.json', 'horae-updater.yml'] : []),
  ]);
  if (release && mac) {
    const bundle = join(output, 'mac-arm64/Horae.app');
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], {
      stdio: 'inherit',
    });
    execFileSync('/usr/bin/xcrun', ['stapler', 'validate', bundle], { stdio: 'inherit' });
    verifyFiles(output, [`Horae-${version}-arm64.dmg`, `Horae-${version}-arm64.zip`]);
  } else if (release) {
    verifyFiles(output, [
      windows ? `Horae-Setup-${version}-x64.exe` : `Horae-${version}-x64.AppImage`,
    ]);
    if (windows) {
      for (const file of [`Horae-Setup-${version}-x64.exe`, 'win-unpacked/Horae.exe']) {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$sig = Get-AuthenticodeSignature -LiteralPath $env:HORAE_VERIFY_RELEASE_FILE; if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $env:HORAE_VERIFY_RELEASE_PUBLISHER) { exit 1 }",
          ],
          {
            windowsHide: true,
            stdio: 'inherit',
            env: {
              ...process.env,
              HORAE_VERIFY_RELEASE_FILE: join(output, file),
              HORAE_VERIFY_RELEASE_PUBLISHER: feed.windowsPublisher,
            },
          },
        );
      }
    }
  }
} finally {
  const target = realpathSync(stage);
  if (
    dirname(target) !== realpathSync(cache) ||
    !basename(target).startsWith('horae-desktop-stage-')
  )
    throw new Error('Unsafe package staging directory.');
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
