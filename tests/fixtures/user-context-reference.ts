import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import type {
  UserContextSource,
  UserContextPackage,
} from '../../packages/kernel/src/user-context.js';

/** Execute the captured pre-refactor function, using the same frozen contract/protocol dependencies. */
export function originalUserContext(): (input: UserContextSource) => UserContextPackage {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const audit = resolve(root, 'research/lifecycle-architecture-audit-20261110');
  const baseline = JSON.parse(readFileSync(resolve(audit, 'user-context-baseline.json'), 'utf8'));
  const code = readFileSync(resolve(audit, baseline.copy), 'utf8');
  if (createHash('sha256').update(code).digest('hex') !== baseline.sha256)
    throw new Error('CONTEXT_REFERENCE_BASELINE_CHANGED');
  const original = resolve(root, baseline.source);
  const require = createRequire(original);
  const referenceRequire = (specifier: string) =>
    require(
      specifier.startsWith('.')
        ? resolve(root, 'dist', relative(root, resolve(dirname(original), specifier)))
        : specifier,
    );
  const compiled = ts.transpileModule(code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
  });
  const module = {
    exports: {} as { buildUserContext: (input: UserContextSource) => UserContextPackage },
  };
  // Captured repository code only. No source inputs are evaluated as JavaScript.
  new Function('require', 'module', 'exports', compiled.outputText)(
    referenceRequire,
    module,
    module.exports,
  );
  return module.exports.buildUserContext;
}
