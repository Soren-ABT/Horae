import { afterAll, expect, vi } from 'vitest';

const statistics = vi.hoisted(() => ({ built: 0, rejected: 0 }));
vi.mock('../../packages/kernel/src/user-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../packages/kernel/src/user-context.js')>();
  const { originalUserContext } = await import('./user-context-reference.js');
  const reference = originalUserContext();
  return {
    ...actual,
    buildUserContext(source: Parameters<typeof actual.buildUserContext>[0]) {
      let expected: ReturnType<typeof reference> | undefined;
      let expectedError: unknown;
      try {
        expected = reference(source);
      } catch (error) {
        expectedError = error;
      }
      let result: ReturnType<typeof actual.buildUserContext>;
      try {
        result = actual.buildUserContext(source);
      } catch (error) {
        statistics.rejected++;
        expect(expectedError, 'new compiler rejected an original valid context').toBeDefined();
        expect((error as { code?: string }).code).toBe((expectedError as { code?: string }).code);
        expect((error as Error).message).toBe((expectedError as Error).message);
        throw error;
      }
      statistics.built++;
      expect(expectedError, 'new compiler accepted an original rejected context').toBeUndefined();
      expect(result.prompt, 'compiled prompt bytes changed').toBe(expected!.prompt);
      expect(result.manifest, 'compiled source/selection/loss manifest changed').toEqual(
        expected!.manifest,
      );
      return result;
    },
  };
});
afterAll(() => {
  process.stdout.write(`context-equivalence ${JSON.stringify(statistics)}\n`);
});
