import { apiDefaults } from './resource-presentation.js';

/** Choosing a service only pre-fills the editor. No credentials or network access here. */
export const connectionServices = [
  { label: '自定义', protocol: 'openai-chat', endpoint: '', format: 'Chat Completions' },
  {
    label: 'DeepSeek',
    protocol: 'anthropic',
    endpoint: 'https://api.deepseek.com/anthropic',
    format: 'Anthropic Messages',
  },
  { label: 'OpenAI', protocol: 'openai', endpoint: apiDefaults.openai, format: 'Responses' },
  {
    label: 'Anthropic',
    protocol: 'anthropic',
    endpoint: apiDefaults.anthropic,
    format: 'Messages',
  },
  { label: 'Google', protocol: 'google', endpoint: apiDefaults.google, format: 'Gemini' },
  {
    label: '本机服务',
    protocol: 'openai-chat',
    endpoint: 'http://127.0.0.1:8791/v1',
    format: 'OpenAI 兼容',
  },
] as const;

export type ConnectionService = (typeof connectionServices)[number];

/** Accept a pasted API method URL only while creating a new connection. */
export function connectionBaseUrl(endpoint: string, protocol: ConnectionService['protocol']) {
  const address = endpoint.trim().replace(/\/+$/, '');
  if ((protocol === 'openai-chat' || protocol === 'openai') && address.endsWith('/v1/embeddings'))
    return address.slice(0, -'/embeddings'.length);
  const suffix = {
    'openai-chat': '/chat/completions',
    openai: '/responses',
    anthropic: '/v1/messages',
    google: '/v1beta/models',
  }[protocol];
  return address.endsWith(suffix) ? address.slice(0, -suffix.length) : address;
}
