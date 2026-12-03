type ColorMode = 'light' | 'dark' | 'system';
let systemColors: MediaQueryList | undefined;
let caption: 'default' | 'dimmed' = 'default';
let appliedChrome = '';

export function prefersDarkColors(): boolean {
  return systemColors?.matches ?? false;
}

export function subscribeSystemColors(listener: () => void): () => void {
  systemColors?.addEventListener('change', listener);
  return () => systemColors?.removeEventListener('change', listener);
}

export function syncWindowChrome(nextCaption = caption): void {
  caption = nextCaption;
  if (typeof window === 'undefined' || !window.horae?.windowChrome) return;
  const { colorScheme, appearance } = document.documentElement.dataset;
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const style = appearance === 'paper' || appearance === 'prism' ? appearance : 'daylight';
  const key = [caption, scheme, style].join('/');
  if (key === appliedChrome) return;
  appliedChrome = key;
  void window.horae.windowChrome({ caption, scheme, style }).catch(() => {
    if (appliedChrome === key) appliedChrome = '';
  });
}

function resolveColors(): void {
  const root = document.documentElement;
  const mode = root.dataset.colorMode;
  root.dataset.colorScheme =
    mode === 'dark' || (mode === 'system' && systemColors?.matches) ? 'dark' : 'light';
  const palette =
    root.dataset.colorScheme === 'dark' ? root.dataset.prismDark : root.dataset.prismLight;
  root.dataset.prismTone = palette === 'alabaster' || palette === 'charcoal' ? 'warm' : 'classic';
  syncWindowChrome();
}

export function applyColorMode(mode: ColorMode): void {
  if (typeof document === 'undefined') return;
  if (!systemColors && typeof window !== 'undefined' && window.matchMedia) {
    systemColors = window.matchMedia('(prefers-color-scheme: dark)');
    systemColors.addEventListener('change', resolveColors);
  }
  document.documentElement.dataset.colorMode = mode;
  resolveColors();
}
