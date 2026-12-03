import { afterEach, expect, it, vi } from 'vitest';
import {
  searchPaletteKeyDown,
  type PaletteKeyboardPorts,
} from '../apps/desktop/src/renderer/search-palette-keyboard.js';

afterEach(() => vi.unstubAllGlobals());
function fixture() {
  class Element {
    focus = vi.fn();
    getClientRects = () => [1];
    closest = () => null;
  }
  vi.stubGlobal('HTMLElement', Element);
  const input = new Element(),
    first = new Element(),
    last = new Element();
  vi.stubGlobal('document', { activeElement: last });
  const ports: PaletteKeyboardPorts = {
    panel: { current: { querySelectorAll: () => [first, input, last] } as never },
    input: { current: input as never },
    dismiss: vi.fn(),
    selectedKey: null,
    enabledRows: [
      { key: 'one', label: 'one', detail: '', icon: 'panel', invoke: vi.fn() },
      { key: 'two', label: 'two', detail: '', icon: 'panel', invoke: vi.fn() },
    ],
    focusRow: vi.fn(),
  };
  const key = (value: string, overrides: Record<string, unknown> = {}) => {
    const event = {
      key: value,
      target: input,
      nativeEvent: { isComposing: false },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...overrides,
    };
    searchPaletteKeyDown(event as never, ports);
    return event;
  };
  return { ports, key, input, first, last };
}
it('keeps keyboard navigation, input Home/End and focus-trap behavior', () => {
  const f = fixture();
  f.key('ArrowDown');
  expect(f.ports.focusRow).toHaveBeenLastCalledWith('one');
  f.ports.selectedKey = 'one';
  f.key('ArrowUp');
  expect(f.ports.focusRow).toHaveBeenLastCalledWith('two');
  expect(f.key('Home').preventDefault).not.toHaveBeenCalled();
  f.key('Tab');
  expect(f.first.focus).toHaveBeenCalledTimes(1);
  vi.stubGlobal('document', { activeElement: f.first });
  f.key('Tab', { shiftKey: true });
  expect(f.last.focus).toHaveBeenCalledTimes(1);
});
it('blocks composing, modified and repeated Enter while keeping plain Enter and Escape', () => {
  const f = fixture();
  f.key('Enter', { nativeEvent: { isComposing: true } });
  f.key('Enter', { ctrlKey: true });
  f.key('Enter', { repeat: true });
  expect(f.ports.dismiss).not.toHaveBeenCalled();
  f.key('Enter');
  expect(f.ports.dismiss).toHaveBeenLastCalledWith(f.ports.enabledRows[0]!.invoke);
  f.key('Escape');
  expect(f.ports.dismiss).toHaveBeenLastCalledWith();
});
