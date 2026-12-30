import type { CSSProperties } from 'react';
import { horaeGlyphs } from './design/horae-glyphs.js';
import { kimiGlyphs } from './design/kimi-glyphs.js';

const paths = {
  'composer-docked':
    'M5 3.5h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM7 14h10v3H7z',
  'composer-centered':
    'M5 3.5h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM7 10.5h10v3H7z',
  save: 'M5 3.5h11L20.5 8v11a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V5A1.5 1.5 0 0 1 5 3.5ZM8 3.5v6h8v-6M8 20v-6.5h8V20',
  table:
    'M5 4.5h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2ZM3 9.5h18M3 14.5h18M9 9.5v10',
  'book-open':
    'M12 5.7C9.2 4.2 6.5 3.6 3 4.4v14c3.5-.8 6.2-.2 9 1.3m0-14c2.8-1.5 5.5-2.1 9-1.3v14c-3.5-.8-6.2-.2-9 1.3Zm0 0v14',
  pencil:
    'm4 15.8 11.9-12a1.9 1.9 0 0 1 2.8 0l1.5 1.5a1.9 1.9 0 0 1 0 2.8L8.3 20l-5.1 1.1ZM14.2 5.8l4 4',
  tools:
    'M14 5a5 5 0 0 0-6.4 6.3L3.6 16a2.8 2.8 0 0 0 4 4l4.7-4a5.2 5.2 0 0 0 6.6-6.4l-3.2 3.1-4-4Z',
  home: 'm3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z',
  'arrow-left': 'M19 12H5m8.6-6.8L5 12l8.6 6.8',
  'arrow-right': 'M5 12h14m-8.6-6.8L19 12l-8.6 6.8',
  slides: 'M3 4h18v13H3zM8 21l4-4 4 4M7 13v-2m4 2V8m4 5v-3',
  monitor:
    'M2.6 6.4a2 2 0 0 1 2-2h14.8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4.6a2 2 0 0 1-2-2ZM1.4 20.4h21.2',
  plus: 'M12 5v14M5 12h14',
  'badge-terminal':
    'M12 2.9 3.5 5.9v6.5c0 5.2 3.6 8.5 8.5 9.8 4.9-1.3 8.5-4.6 8.5-9.8V5.9ZM9.5 9.4l2.6 2.6-2.6 2.6M14.5 14.6h3.3',
  compose:
    'M13 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 3l5 5M10 14l-1 4 4-1L22 8l-5-5Z',
  close: 'm6 6 12 12M18 6 6 18',
  'arrow-up': 'M12 20V4m-6 6 6-6 6 6',
  'move-first': 'M5 4h14m-7 16V8m-4 4 4-4 4 4',
  'grip-vertical': 'M9 6h.01m5.99 0h.01M9 12h.01m5.99 0h.01M9 18h.01m5.99 0h.01',
  chevron: 'm9 5 7 7-7 7',
  'chevron-down': 'm6 9.6 6 6 6-6',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  shield: 'M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7Zm-4 9 3 3 5-6',
  check: 'm5 12 4.5 4.5L19 7',
  alert: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM12 8v4M12 16h.01',
  paperclip: 'm8 12 7-7a4 4 0 0 1 6 6L10 22a6 6 0 0 1-8-8L13 3m-7 13 10-10',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8',
  inbox:
    'M4 13h4l2 3h4l2-3h4M4 13V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v8M4 13v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6',
  pin: 'm15.7 3.2 5.1 5.1-2.6 1.2-3.1 4.4.5 2.7-2 1.2-3.4-3.4-6.6 6.6-.7-.7 6.6-6.6-3.4-3.4 1.2-2 2.7.5 4.4-3.1Z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 20h16',
  'file-plus': 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5M9 14h6M12 11v6',
  speaker: 'M4 10v4h4l5 4V6L8 10H4Zm12-1a4 4 0 0 1 0 6',
  'arrow-down': 'M12 4v16m-6-6 6 6 6-6',
  thumb:
    'M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3Zm0 0 4-7a1 1 0 0 1 1.8.2L14 9h4.4a2 2 0 0 1 2 2.4l-1.2 6a2 2 0 0 1-2 1.6H7',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16',
  maximize: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
  restore: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  fold: 'M5 3h14M5 21h14M9 7l3 3 3-3m-6 10 3-3 3 3',
  unfold: 'M5 3h14M5 21h14M9 10l3-3 3 3m-6 4 3 3 3-3',
  wrap: 'M3 6h17M3 11h13a3.5 3.5 0 0 1 0 7h-5m2.5-2.5L11 18l2.5 2.5M3 16h4',
  diff: 'M4 5h16v14H4ZM12 5v14M6.5 10h3m-1.5-1.5v3m6.5 1h3',
  refresh: 'M20 11a8 8 0 1 0-2.3 7M20 4v7h-7',
  grid: 'M4 4h6v6H4Zm10 0h6v6h-6ZM4 14h6v6H4Zm10 0h6v6h-6Z',
  branch:
    'M6 4v11m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm12-9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v3a5 5 0 0 1-5 5H6',
  sun: 'M12 4V2m0 20v-2M4 12H2m20 0h-2M5.6 5.6 4.2 4.2m15.6 15.6-1.4-1.4M18.4 5.6l1.4-1.4M4.2 19.8l1.4-1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  sliders: 'M4 7h9M17 7h3M4 17h5M13 17h7M15 4v6M9 14v6',
  bell: 'M18 9a6 6 0 0 0-12 0c0 4.7-2.5 5-2.5 7 0 .8.7 1.2 1.5 1.2h14c.8 0 1.5-.4 1.5-1.2 0-2-2.5-2.3-2.5-7ZM10 20a2.3 2.3 0 0 0 4 0',
  'file-edit':
    'M18.5 8v-.7L14 3H6.6A1.6 1.6 0 0 0 5 4.6v14.8A1.6 1.6 0 0 0 6.6 21H10M13.5 3v5H18m-5.7 13 .6-3.8 5.6-5.7a1.8 1.8 0 0 1 2.7 2.6l-5.6 5.7Z',
  'file-delete':
    'M14 3H6.6A1.6 1.6 0 0 0 5 4.6v14.8A1.6 1.6 0 0 0 6.6 21h10.8a1.6 1.6 0 0 0 1.6-1.6V8Zm0 0v5h5M9 14h6',
  'file-search':
    'M18.5 8v-.7L14 3H6.6A1.6 1.6 0 0 0 5 4.6v14.8A1.6 1.6 0 0 0 6.6 21H10M13.5 3v5H18m-2 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm3 7 3 3',
  'file-history': 'M4.5 4.5h15v15h-15zM8.5 9h7m-7 3h5m-5 3H11',
  markdown:
    'M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM5.3 15V9l3.2 3.4L11.7 9v6m4.8-6v6m-2-2 2 2.2 2-2.2',
  pdf: 'M14 2.8H6.6A1.6 1.6 0 0 0 5 4.4v15.2a1.6 1.6 0 0 0 1.6 1.6h10.8a1.6 1.6 0 0 0 1.6-1.6V8Zm0 0V8h5M8.6 17.5c2.4-2.6 4.6-8.6 2.7-8.5-2.4.1 2.4 7 4.8 6 1.9-2.6-10.3-.5-7.5 2.5Z',
  latex: 'M4 5v14h16v-4M8 8V5h12v3m-6-3v10.5m-2.5 0h5',
  'work-tools':
    'M8 7V5a1.7 1.7 0 0 1 1.7-1.7h4.6A1.7 1.7 0 0 1 16 5v2M5 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm-2 5.5h18M8 11v3m8-3v3',
  'project-files':
    'M3 8V6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v1M3 8v10a2 2 0 0 0 2 2h5m2.2.5.8-3.5 5.3-5.3a1.8 1.8 0 0 1 2.6 2.6l-5.3 5.3Z',
  'code-file':
    'M14 3H6.6A1.6 1.6 0 0 0 5 4.6v14.8A1.6 1.6 0 0 0 6.6 21h10.8a1.6 1.6 0 0 0 1.6-1.6V8Zm0 0v5h5m-9 4-2 2 2 2m4-4 2 2-2 2',
  'document-preview':
    'M19 10V5a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3M9 7h6m-6 4h3m-1 5.5q5.5-8 11 0-5.5 8-11 0Zm5.5 0h.01',
  queue: 'M3 6h17M3 12h11M3 18h8m7 2v-9l-3 3m3-3 3 3',
  tag: 'M3.5 4.8a1.3 1.3 0 0 1 1.3-1.3h6L21 13.7 13.7 21 3.5 10.8Zm4.7 3.4h.1',
  'branch-chat':
    'M3 8a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v1M3 8v6a4 4 0 0 0 2 3.5V21l5-3h1m4-5h6v6m0-6-7 7',
  stop: 'M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
};

const glyphs = { ...paths, ...kimiGlyphs, ...horaeGlyphs };
export type IconName = keyof typeof glyphs;

/** Labels belong to the control. A glyph never adds a second accessible name. */
export function Icon({
  name,
  size = 19,
  style,
  running = false,
  strokeWidth = 1.8,
}: {
  name: IconName;
  size?: number;
  style?: CSSProperties;
  running?: boolean;
  strokeWidth?: number;
}) {
  const artwork = glyphs[name];
  const filled = Object.hasOwn(kimiGlyphs, name) || name === 'stop';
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
      data-icon={name}
      data-running={running || undefined}
      style={style}
    >
      {typeof artwork === 'string' ? <path d={artwork} /> : artwork}
    </svg>
  );
}
