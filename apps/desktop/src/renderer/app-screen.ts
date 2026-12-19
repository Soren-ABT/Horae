import { useCallback, useRef, useState } from 'react';
import { visibleElement, visibleSurface } from './ui/focus-surface.js';

type Screen = 'chat' | 'settings' | 'library' | 'samples' | 'model-test' | 'scheduled';
export function useAppScreen() {
  const [screen, setActive] = useState<Screen>('chat');
  const current = useRef(screen);
  const settingsOrigin = useRef(screen);
  const navigationIntent = useRef(0);
  const setScreen = useCallback((next: Screen) => {
    if (next === 'settings' && current.current !== next) settingsOrigin.current = current.current;
    current.current = next;
    navigationIntent.current++;
    setActive(next);
  }, []);
  return { screen, setScreen, navigationIntent, settingsOrigin };
}

export function restoreSettingsFocus(previous: HTMLElement | null, screen: Screen) {
  // A keyboard or pointer action can move focus before the scheduled restoration runs.
  const active = document.activeElement;
  if (active !== document.body && visibleElement(active)) return;
  const targets =
    screen === 'library'
      ? '.library-search input'
      : screen === 'scheduled'
        ? '.scheduled-sidebar-row.is-create'
        : '#followup-message, #root-goal';
  const target =
    visibleElement(previous) && previous !== document.body
      ? previous
      : (visibleSurface(targets) ?? visibleSurface('.profile-trigger'));
  target?.focus({ preventScroll: true });
}
