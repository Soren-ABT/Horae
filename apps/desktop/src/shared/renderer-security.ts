import { sideBrowserUrl } from '../../../../packages/contracts/src/side-browser.js';
export function isExternalHttpsUrl(value: string) {
  return sideBrowserUrl(value)?.startsWith('https://') === true;
}
export function isTrustedDocument(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'app:' &&
      parsed.hostname === 'local' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname === '/index.html'
    );
  } catch {
    return false;
  }
}

export const rendererCsp =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src app://preview; form-action 'none'";
