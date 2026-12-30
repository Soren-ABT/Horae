import { existsSync } from 'node:fs';
import { join } from 'node:path';

// pnpm may list the children of a shared installation on just one occurrence.
export function indexChildren(dependencies, index = new Map()) {
  for (const pkg of Object.values(dependencies)) {
    const children = { ...pkg.dependencies, ...pkg.optionalDependencies };
    if (!Object.keys(children).length) continue;
    index.set(pkg.path, { ...index.get(pkg.path), ...children });
    indexChildren(children, index);
  }
  return index;
}

// An installer must create these paths before Node can start. Put the most
// frequently requested installation at the nearest shared node_modules level.
// Direct dependencies always win. Other versions stay under their consumers.
// Use pnpm paths as identities because equal versions can have different peers.
export function windowsPackageLevel(direct, index, inherited, installed = isInstalled) {
  const candidates = new Map();
  const seen = new Set();
  const pending = Object.entries(direct);
  for (const [name, pkg] of pending) {
    if (inherited.get(name) === pkg.path || !installed(pkg.path)) continue;
    if (!Object.hasOwn(direct, name)) {
      if (!candidates.has(name)) candidates.set(name, new Map());
      const versions = candidates.get(name);
      const requests = versions.get(pkg.path)?.requests ?? 0;
      versions.set(pkg.path, { pkg, requests: requests + 1 });
    }
    if (seen.has(pkg.path)) continue;
    seen.add(pkg.path);
    pending.push(...Object.entries(index.get(pkg.path) ?? {}));
  }
  const shared = [];
  for (const [name, versions] of candidates) {
    const [preferred] = [...versions.values()].sort((a, b) => b.requests - a.requests);
    shared.push([name, preferred.pkg]);
  }
  return { ...direct, ...Object.fromEntries(shared) };
}

function isInstalled(path) {
  return existsSync(join(path, 'package.json'));
}
