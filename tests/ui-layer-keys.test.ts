import { describe, expect, it } from 'vitest';
import { appShortcut } from '../apps/desktop/src/renderer/app-shortcuts.js';
import { menuIndex, menuOwnsKey } from '../apps/desktop/src/renderer/ui/menu-navigation.js';

const plain = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, code: '' };

describe('application shortcut routing', () => {
  it.each(['ctrlKey', 'metaKey'] as const)(
    'resolves %s search, commands and shortcuts separately',
    (modifier) => {
      const pressed = { ...plain, [modifier]: true };
      expect(appShortcut({ ...pressed, key: 'k' })).toBe('search');
      expect(appShortcut({ ...pressed, key: 'P', shiftKey: true })).toBe('commands');
      expect(appShortcut({ ...pressed, key: '/' })).toBe('shortcuts');
      expect(appShortcut({ ...pressed, key: '、', code: 'Slash' })).toBe('shortcuts');
      expect(appShortcut({ ...pressed, key: ',' })).toBe('settings');
    },
  );

  it('does not steal plain typing, workspace bindings or AltGr chords', () => {
    expect(appShortcut({ ...plain, key: '/' })).toBeUndefined();
    expect(appShortcut({ ...plain, key: 'P', shiftKey: true })).toBeUndefined();
    expect(appShortcut({ ...plain, key: 'p', ctrlKey: true })).toBeUndefined();
    expect(appShortcut({ ...plain, key: 'B', shiftKey: true, ctrlKey: true })).toBeUndefined();
    expect(appShortcut({ ...plain, key: '/', ctrlKey: true, altKey: true })).toBeUndefined();
    expect(appShortcut({ ...plain, key: 'Escape', altKey: true })).toBeUndefined();
  });

  it('preserves desktop navigation and plain Escape', () => {
    expect(appShortcut({ ...plain, key: 'Escape' })).toBe('dismiss');
    expect(appShortcut({ ...plain, key: 'ArrowLeft', altKey: true })).toBe('back');
    expect(appShortcut({ ...plain, key: 'ArrowRight', altKey: true })).toBe('forward');
    expect(appShortcut({ ...plain, key: 'N', ctrlKey: true })).toBe('new');
    expect(appShortcut({ ...plain, key: 'S', ctrlKey: true, shiftKey: true })).toBe('sidebar');
  });
});

describe('menu keyboard intent', () => {
  it('enters the edge in the requested direction even after the focused item disappeared', () => {
    for (const size of [1, 2, 5, 250]) {
      expect(menuIndex('ArrowUp', -1, size)).toBe(size - 1);
      expect(menuIndex('ArrowDown', -1, size)).toBe(0);
      expect(menuIndex('Home', size - 1, size)).toBe(0);
      expect(menuIndex('End', 0, size)).toBe(size - 1);
      expect(menuIndex('ArrowDown', size - 1, size)).toBe(0);
      expect(menuIndex('ArrowUp', 0, size)).toBe(size - 1);
      for (let index = 0; index < size; index++)
        expect(menuIndex('ArrowDown', menuIndex('ArrowUp', index, size), size)).toBe(index);
    }
    expect(menuIndex('ArrowUp', -1, 0)).toBe(-1);
    expect(menuIndex('Enter', 0, 5)).toBe(-1);
  });

  it('leaves composing and modified keys to their owners, including legacy IME key 229', () => {
    const intent = (props: object) =>
      menuOwnsKey({
        ...plain,
        key: 'ArrowUp',
        defaultPrevented: false,
        nativeEvent: {},
        ...props,
      } as Parameters<typeof menuOwnsKey>[0]);
    expect(intent({})).toBe(true);
    expect(intent({ key: 'Tab', shiftKey: true })).toBe(true);
    for (const props of [
      { nativeEvent: { isComposing: true } },
      { nativeEvent: { keyCode: 229 } },
      { defaultPrevented: true },
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
      { key: 'Escape', shiftKey: true },
    ])
      expect(intent(props)).toBe(false);
  });
});
