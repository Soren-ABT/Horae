import { afterEach, vi } from 'vitest';

type Effect = { deps: readonly unknown[] | undefined; cleanup: (() => void) | undefined };
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  effects: [] as Effect[],
  queued: [] as Array<() => void>,
  writes: [] as unknown[],
  cursor: 0,
  effectCursor: 0,
}));
vi.mock('react', async (importOriginal) => {
  const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const effect = (setup: () => (() => void) | void, deps?: readonly unknown[]) => {
    const index = hooks.effectCursor++,
      previous = hooks.effects[index];
    if (previous && same(previous.deps, deps)) return;
    hooks.queued.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: setup() ?? undefined };
    });
  };
  const memo = (create: () => unknown, deps?: readonly unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as
      { deps?: readonly unknown[]; value: unknown } | undefined;
    if (previous && same(previous.deps, deps)) return previous.value;
    const value = create();
    hooks.slots[index] = { deps, value };
    return value;
  };
  return {
    ...(await importOriginal<typeof import('react')>()),
    createContext: (value: unknown) => ({ value }),
    useContext: (context: { value: unknown }) => context.value,
    useEffect: effect,
    useEffectEvent: (callback: unknown) => callback,
    useLayoutEffect: effect,
    useMemo: memo,
    useCallback: (value: unknown, deps?: readonly unknown[]) => memo(() => value, deps),
    useId: () => memo(() => 'p06-test-id', []),
    useRef(value: unknown) {
      const index = hooks.cursor++;
      return (hooks.slots[index] ??= { current: value });
    },
    useState(initial: unknown) {
      const index = hooks.cursor++;
      let cell = hooks.slots[index] as { value: unknown; set: (next: unknown) => void } | undefined;
      if (!cell) {
        const value = typeof initial === 'function' ? initial() : initial;
        cell = {
          value,
          set(next) {
            cell!.value = typeof next === 'function' ? next(cell!.value) : next;
            hooks.writes.push(cell!.value);
          },
        };
        hooks.slots[index] = cell;
      }
      return [cell.value, cell.set];
    },
  };
});
function render<T>(run: () => T): T {
  hooks.cursor = hooks.effectCursor = 0;
  const result = run();
  for (const commit of hooks.queued.splice(0)) commit();
  return result;
}
function unmount() {
  for (const effect of hooks.effects.splice(0)) effect.cleanup?.();
  hooks.slots.length = 0;
}
function browser(api: Record<string, unknown>) {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('document', {
    documentElement: { dataset: {} },
    activeElement: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      horae: { onChange: () => () => {}, windowChrome: async () => {}, ...api },
    }),
  );
}
afterEach(async () => {
  unmount();
  await vi.runOnlyPendingTimersAsync();
  hooks.writes.length = hooks.queued.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

export { browser, hooks, render, unmount };
