import { z } from 'zod';
import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { HoraeError } from '../../contracts/src/index.js';
import type { ExternalMcpHttpConfig } from '../../contracts/src/external-mcp.js';

const oauthCredentialSchema = z.strictObject({
  version: z.literal(1),
  redirectUrl: z.url(),
  client: z.looseObject({ client_id: z.string().min(1), issuer: z.string().min(1) }),
  tokens: z.looseObject({
    access_token: z.string().min(1),
    token_type: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    issuer: z.string().min(1),
  }),
});

export type McpOAuthCredential = {
  version: 1;
  redirectUrl: string;
  client: StoredOAuthClientInformation;
  tokens: StoredOAuthTokens;
};

export function readMcpOAuthCredential(encoded: string): McpOAuthCredential {
  const result = oauthCredentialSchema.parse(JSON.parse(encoded));
  const url = new URL(result.redirectUrl);
  if (
    url.origin !== 'http://127.0.0.1:' + url.port ||
    url.pathname !== '/oauth/callback' ||
    url.search ||
    url.hash ||
    result.client.issuer !== result.tokens.issuer
  )
    throw new Error('INVALID_MCP_OAUTH_CREDENTIAL');
  return result;
}

export function mcpAuthenticationRequired(): HoraeError {
  return new HoraeError(
    'MCP_AUTH_REQUIRED',
    'Authorize the selected MCP server in the integration settings',
  );
}

export class McpOAuthProvider implements OAuthClientProvider {
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl?: string;
  private verifier?: string;
  private discovery?: OAuthDiscoveryState;
  private client: StoredOAuthClientInformation | undefined;
  private tokenSet: StoredOAuthTokens | undefined;

  constructor(
    readonly redirectUrl: string,
    client: ExternalMcpHttpConfig['oauthClient'],
    private readonly options: {
      state?: string;
      authorize?: (url: URL) => void;
      persist?: (credential: McpOAuthCredential) => Promise<void>;
      credential?: McpOAuthCredential;
    },
  ) {
    this.clientMetadata = {
      client_name: 'Horae',
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    if (client?.kind === 'metadata') this.clientMetadataUrl = client.url;
    this.client =
      options.credential?.client ??
      (client?.kind === 'registered' ? { client_id: client.id } : undefined);
    this.tokenSet = options.credential?.tokens;
  }

  state() {
    if (!this.options.state) throw mcpAuthenticationRequired();
    return this.options.state;
  }

  clientInformation() {
    return this.client;
  }

  saveClientInformation(client: StoredOAuthClientInformation) {
    this.client = client;
  }

  tokens() {
    return this.tokenSet;
  }

  async saveTokens(tokens: StoredOAuthTokens) {
    const retained =
      tokens.refresh_token ??
      (tokens.issuer === this.tokenSet?.issuer ? this.tokenSet?.refresh_token : undefined);
    this.tokenSet = retained ? { ...tokens, refresh_token: retained } : tokens;
    await this.options.persist?.(this.credential());
  }

  credential(): McpOAuthCredential {
    if (!this.client || !this.tokenSet) throw mcpAuthenticationRequired();
    return {
      version: 1,
      redirectUrl: this.redirectUrl,
      client: this.client,
      tokens: this.tokenSet,
    };
  }

  redirectToAuthorization(url: URL) {
    if (!this.options.authorize) throw mcpAuthenticationRequired();
    this.options.authorize(url);
  }

  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }

  codeVerifier() {
    if (!this.verifier) throw mcpAuthenticationRequired();
    return this.verifier;
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState) {
    this.discovery = discovery;
  }

  discoveryState() {
    return this.discovery;
  }
}
