import type { CSSProperties } from 'react';

export type IconName =
  | 'home'
  | 'home-filled'
  | 'arrow-left'
  | 'arrow-right'
  | 'panel-left'
  | 'sun'
  | 'search'
  | 'sliders'
  | 'bell'
  | 'panel'
  | 'monitor'
  | 'plus'
  | 'compose'
  | 'folder'
  | 'settings'
  | 'gear'
  | 'badge-terminal'
  | 'waveform'
  | 'cluster'
  | 'arrow-up'
  | 'chevron'
  | 'chevron-down'
  | 'activity'
  | 'reasoning'
  | 'shield'
  | 'check'
  | 'hand'
  | 'alert'
  | 'paperclip'
  | 'copy'
  | 'external'
  | 'mic'
  | 'inbox'
  | 'pin'
  | 'archive'
  | 'clock'
  | 'close'
  | 'download'
  | 'file-plus'
  | 'speaker'
  | 'arrow-down'
  | 'thumb'
  | 'file'
  | 'code'
  | 'globe'
  | 'terminal'
  | 'maximize'
  | 'restore'
  | 'fold'
  | 'unfold'
  | 'panel-right'
  | 'wrap'
  | 'more'
  | 'diff'
  | 'refresh'
  | 'lamp'
  | 'link'
  | 'side-chat'
  | 'grid'
  | 'branch';
const paths: Record<IconName, string> = {
  home: 'm3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z',
  'home-filled': 'M12 4 21 10h-1.6v10.7h-5.8v-3.8a2.6 2.6 0 0 0-5.2 0v3.8H4.6V10H3Z',
  'arrow-left': 'M19 12H5m8.6-6.8L5 12l8.6 6.8',
  'arrow-right': 'M5 12h14m-8.6-6.8L19 12l-8.6 6.8',
  'panel-left': 'M4.5 7a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2ZM9 5v14',
  panel: 'M9 4v16M4 4h16v16H4Z',
  monitor:
    'M2.6 6.4a2 2 0 0 1 2-2h14.8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4.6a2 2 0 0 1-2-2ZM1.4 20.4h21.2',
  plus: 'M12 5v14M5 12h14',
  waveform: 'M3.4 10.4v3.2M7.9 5.6v12.8M12.4 8.6v6.8M16.9 7.1v9.8M21.4 10.9v2.2',
  'badge-terminal':
    'M12 2.9 3.5 5.9v6.5c0 5.2 3.6 8.5 8.5 9.8 4.9-1.3 8.5-4.6 8.5-9.8V5.9ZM9.5 9.4l2.6 2.6-2.6 2.6M14.5 14.6h3.3',
  gear: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  compose:
    'M13 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 3l5 5M10 14l-1 4 4-1L22 8l-5-5Z',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Zm0 3h18',
  settings: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-14v5l3.2 2',
  close: 'm6 6 12 12M18 6 6 18',
  cluster: 'M12 4v5M5 15v-4h14v4M3 16h4v4H3ZM10 1h4v4h-4ZM17 16h4v4h-4Z',
  'arrow-up': 'M12 20V4m-6 6 6-6 6 6',
  chevron: 'm9 5 7 7-7 7',
  'chevron-down': 'm6 9.6 6 6 6-6',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  reasoning: 'M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0c-1 1-1 2-1 3H9c0-1 0-2-1-3Z',
  shield: 'M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7Zm-4 9 3 3 5-6',
  check: 'm5 12 4.5 4.5L19 7',
  hand: 'M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
  alert: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM12 8v4M12 16h.01',
  paperclip: 'm8 12 7-7a4 4 0 0 1 6 6L10 22a6 6 0 0 1-8-8L13 3m-7 13 10-10',
  copy: 'M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1Zm-3 6H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8',
  inbox:
    'M4 13h4l2 3h4l2-3h4M4 13V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v8M4 13v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6',
  pin: 'm15.7 3.2 5.1 5.1-2.6 1.2-3.1 4.4.5 2.7-2 1.2-3.4-3.4-6.6 6.6-.7-.7 6.6-6.6-3.4-3.4 1.2-2 2.7.5 4.4-3.1Z',
  archive: 'M3 5h18v4H3ZM5 9v9.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V9M10 13h4',
  download: 'M12 3v12m-5-5 5 5 5-5M4 20h16',
  'file-plus': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5M9 14h6M12 11v6',
  speaker: 'M4 10v4h4l5 4V6L8 10H4Zm12-1a4 4 0 0 1 0 6',
  'arrow-down': 'M12 4v16m-6-6 6 6 6-6',
  thumb:
    'M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3Zm0 0 4-7a1 1 0 0 1 1.8.2L14 9h4.4a2 2 0 0 1 2 2.4l-1.2 6a2 2 0 0 1-2 1.6H7',
  file: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.4-2.1 3.8-5.1 3.8-9S14.4 5.1 12 3m0 18c-2.4-2.1-3.8-5.1-3.8-9S9.6 5.1 12 3M3.4 9h17.2M3.4 15h17.2',
  terminal: 'M3.5 5.5h17v13h-17Zm3.8 4 3 3-3 3M13 15.5h4',
  maximize: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
  restore: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  fold: 'M5 3h14M5 21h14M9 7l3 3 3-3m-6 10 3-3 3 3',
  unfold: 'M5 3h14M5 21h14M9 10l3-3 3 3m-6 4 3 3 3-3',
  'panel-right':
    'M3.5 5.5a1.5 1.5 0 0 1 1.5-1.5h14a1.5 1.5 0 0 1 1.5 1.5v13a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5ZM14.5 4v16',
  wrap: 'M3 6h17M3 11h13a3.5 3.5 0 0 1 0 7h-5m2.5-2.5L11 18l2.5 2.5M3 16h4',
  more: 'M4.5 12h1M11.5 12h1M18.5 12h1',
  diff: 'M4 5h16v14H4ZM12 5v14M6.5 10h3m-1.5-1.5v3m6.5 1h3',
  refresh: 'M20 11a8 8 0 1 0-2.3 7M20 4v7h-7',
  lamp: 'M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0c-1 1-1 2-1 3H9c0-1 0-2-1-3Z',
  link: 'm9.5 14.5 5-5M7.5 17.5l-1 1a3.5 3.5 0 0 1-5-5l3-3a3.5 3.5 0 0 1 5 0m2 7 1-1a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1',
  'side-chat': 'M4 5.5h16v11H9l-5 4Zm4 4h8M8 13h5',
  grid: 'M4 4h6v6H4Zm10 0h6v6h-6ZM4 14h6v6H4Zm10 0h6v6h-6Z',
  branch:
    'M6 4v11m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm12-9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v3a5 5 0 0 1-5 5H6',
  sun: 'M12 4V2m0 20v-2M4 12H2m20 0h-2M5.6 5.6 4.2 4.2m15.6 15.6-1.4-1.4M18.4 5.6l1.4-1.4M4.2 19.8l1.4-1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  search: 'M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16Zm10 2-4.35-4.35',
  sliders: 'M4 7h9M17 7h3M4 17h5M13 17h7M15 4v6M9 14v6',
  bell: 'M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8M13.7 21a2 2 0 0 1-3.4 0',
};

/** Glyphs drawn as solid silhouettes instead of 1.6px outlines. */
const solid: Partial<Record<IconName, boolean>> = { 'home-filled': true };

export function Icon({
  name,
  size = 19,
  style,
  strokeWidth = 1.6,
}: {
  name: IconName;
  size?: number;
  style?: CSSProperties;
  strokeWidth?: number;
}) {
  const filled = solid[name] === true;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke={filled ? 'none' : 'currentColor'}
      strokeWidth={filled ? undefined : strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      <path d={paths[name]} />
    </svg>
  );
}
