import { protocol, session } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { rendererCsp } from '../shared/security.js';
export function registerRendererProtocol(rendererRoot: string): void {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      if (
        url.hostname !== 'local' ||
        url.port ||
        url.username ||
        url.password ||
        request.method !== 'GET'
      )
        return new Response('Forbidden', { status: 403 });
      const target = resolve(rendererRoot, '.' + decodeURIComponent(url.pathname));
      const rel = relative(rendererRoot, target);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
        return new Response('Forbidden', { status: 403 });
      const types: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2',
      };
      const contentType = types[extname(target)];
      if (!contentType) return new Response('Not found', { status: 404 });
      const content = await readFile(target);
      const styleNonce = rel === 'index.html' ? randomBytes(16).toString('base64') : null;
      return new Response(
        styleNonce ? content.toString('utf8').replace('HORAE_STYLE_NONCE', styleNonce) : content,
        {
          headers: {
            'Content-Type': contentType,
            'Content-Security-Policy': styleNonce
              ? `${rendererCsp}; style-src-elem 'self' 'nonce-${styleNonce}'`
              : rendererCsp,
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
}
