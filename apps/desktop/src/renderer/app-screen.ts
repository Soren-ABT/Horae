import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { visibleElement, visibleSurface } from './ui/focus-surface.js';

type Screen = 'chat' | 'settings' | 'library' | 'samples' | 'model-test' | 'scheduled';
export function useAppScreen() {
  const [screen, setActive] = useState<Screen>('chat');
  const current = useRef(screen);
  const settingsOrigin = useRef(screen);
  const settingsFocus = useRef<{ opener: Element | null; exiting: Element | null } | null>(null);
  const navigationIntent = useRef(0);
  const setScreen = useCallback((next: Screen) => {
    if (next === 'settings' && current.current !== next) {
      settingsOrigin.current = current.current;
      settingsFocus.current = { opener: document.activeElement, exiting: null };
    } else if (current.current === 'settings' && next !== 'settings' && settingsFocus.current) {
      settingsFocus.current.exiting = document.activeElement;
    }
    current.current = next;
    navigationIntent.current++;
    setActive(next);
  }, []);
  // History, shortcuts and the explicit close button all leave the same surface.
  useLayoutEffect(() => {
    if (screen === 'settings' || !settingsFocus.current) return;
    const { opener, exiting } = settingsFocus.current;
    settingsFocus.current = null;
    if (screen !== settingsOrigin.current) return;
    const intent = navigationIntent.current;
    const frame = requestAnimationFrame(() => {
      if (navigationIntent.current === intent) restoreSettingsFocus(opener, screen, exiting);
    });
    return () => cancelAnimationFrame(frame);
  }, [screen]);
  return { screen, setScreen, navigationIntent, settingsOrigin };
}

export function restoreSettingsFocus(
  previous: Element | null,
  screen: Screen,
  exiting: Element | null = null,
) {
  // Profile and titlebar controls survive navigation. Only a new focus target
  // should take priority over returning to the control that opened settings.
  const active = document.activeElement;
  if (active !== document.body && active !== exiting && visibleElement(active)) return;
  const targets =
    screen === 'library'
      ? '.library-search input:enabled'
      : screen === 'scheduled'
        ? '.scheduled-sidebar-row.is-create:enabled'
        : '#followup-message:enabled, #root-goal:enabled';
  const target =
    visibleElement(previous) &&
    previous !== document.body &&
    !previous.matches(':disabled, [aria-disabled="true"]')
      ? previous
      : (visibleSurface(targets) ?? visibleSurface('.profile-trigger:enabled'));
  target?.focus({ preventScroll: true });
}
