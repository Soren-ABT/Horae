import type { MainCall } from './ipc-types.js';

/** Windows draws the caption buttons above the page and its search overlay. */
const lightBackgrounds = {
  daylight: { default: '#f3f3f3', dimmed: '#d4d4d4' },
  paper: { default: '#eee8de', dimmed: '#cfcac1' },
  prism: { default: '#f2f2f2', dimmed: '#d3d3d3' },
};
const darkBackground = { default: '#1c1c1c', dimmed: '#181818' };

export function captionColors({
  scheme = 'light',
  style = 'daylight',
  caption,
}: MainCall<'windowChrome'>['args']) {
  return {
    color: (scheme === 'dark' ? darkBackground : lightBackgrounds[style])[caption],
    symbolColor: scheme === 'dark' ? '#e4e1dc' : '#292929',
    height: 40,
  };
}
