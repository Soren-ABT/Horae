import { describe, expect, it } from 'vitest';
import {
  analyzeModule,
  forbiddenDependency,
  importedPackage,
} from '../scripts/check-architecture.mjs';

describe('architecture boundary enforcement', () => {
  it('recognizes type imports, re-exports, dynamic imports and require with either quote style', () => {
    const module = analyzeModule(
      `
      import type { Engine } from "../../../../packages/kernel/src/engine.js";
      export * from '../../../../packages/storage/src/index.js';
      const a = import("../../../../packages/control/src/index.js");
      const b = require('../../../../packages/host/src/index.js');
      type T = import("../../../../packages/providers/src/types.js").Config;
    `,
      'apps/desktop/src/renderer/feature.ts',
    );
    expect(module.imports).toHaveLength(5);
    expect(
      ['kernel', 'storage', 'control', 'host', 'providers'].every((name) =>
        forbiddenDependency(
          'apps/desktop/src/renderer/feature.ts',
          `packages/${name}/src/index.js`,
        ),
      ),
    ).toBe(true);
  });
  it('keeps contracts independent of implementation while allowing domain contracts', () => {
    expect(
      forbiddenDependency('packages/contracts/src/task.ts', 'packages/kernel/src/engine.js'),
    ).toBe(true);
    expect(
      forbiddenDependency('packages/providers/src/index.ts', 'packages/control/src/service.js'),
    ).toBe(true);
    expect(
      forbiddenDependency(
        'apps/desktop/src/renderer/feature.ts',
        'packages/contracts/src/desktop-read.js',
      ),
    ).toBe(false);
    expect(
      forbiddenDependency('packages/control/src/service.ts', 'packages/kernel/src/index.js'),
    ).toBe(false);
  });
  it('attributes npm, local workspace and native resolver imports to their owning manifest', () => {
    const file = 'packages/control/src/language/external.ts';
    const source = `const resolver = createRequire(import.meta.url);
      resolver.resolve('pyright/langserver.index.js'); resolver('@org/package/subpath');
      resolver.resolve('transitive-native', { paths: [otherOwner] });
      import type { Task } from '../../../contracts/src/index.js';
      import './local.js'; import path from 'node:path';`;
    expect(
      analyzeModule(source, file).imports.map((specifier: string) =>
        importedPackage(file, specifier),
      ),
    ).toEqual(['pyright', '@org/package', '@horae/contracts', null, null]);
  });
});
