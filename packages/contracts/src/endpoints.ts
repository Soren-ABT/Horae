import { z } from 'zod';
import { fixedBackendEndpoint, type ModelBackend } from './model-backend.js';

export const RemoteEndpointSchema = z
  .string()
  .url()
  .max(2048)
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return; // The URL schema already supplies the structured validation issue.
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const [a, b] = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host.split('.').map(Number) : [];
    const privateHost =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      a === 127 ||
      a === 0 ||
      a === 10 ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168) ||
      (host.includes(':') &&
        (/^(fc|fd|fe[89ab])/.test(host) || host === '::' || host.startsWith('::ffff:')));
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      privateHost
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Endpoint must be remote HTTPS without credentials, query or fragment',
      });
    }
  });

export const LoopbackEndpointSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      ['http:', 'https:'].includes(url.protocol) &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, 'Use a loopback service endpoint');
export const ModelEndpointSchema = z.union([RemoteEndpointSchema, LoopbackEndpointSchema]);

export function modelEndpointAllowed(endpoint: string, backend?: ModelBackend): boolean {
  if (backend?.kind === 'openai-chat') return ModelEndpointSchema.safeParse(endpoint).success;
  if (backend?.kind === 'plugin')
    return URL.parse(endpoint)?.href.replace(/\/$/u, '') === fixedBackendEndpoint(backend);
  return (backend?.kind === 'ollama' ? LoopbackEndpointSchema : RemoteEndpointSchema).safeParse(
    endpoint,
  ).success;
}
