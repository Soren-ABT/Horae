import { HoraeError } from '../../contracts/src/index.js';
import {
  ConfigureWebSearchSchema,
  WEB_SEARCH_HOST,
  type WebSearchProfile,
  type WebSearchSettings,
} from '../../contracts/src/web-search.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { CredentialVault } from './vault.js';

export class WebSearchSettingsService {
  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly vault: Pick<CredentialVault, 'put' | 'remove'>,
  ) {}

  private profile() {
    return this.client.request<WebSearchProfile | null>('network.searchProfile');
  }

  private view(profile: WebSearchProfile | null): WebSearchSettings {
    return {
      provider: 'brave',
      host: WEB_SEARCH_HOST,
      revision: profile?.revision ?? null,
      configured: !!profile?.credentialRef,
    };
  }

  async read(): Promise<WebSearchSettings> {
    return this.view(await this.profile());
  }

  async configure(raw: unknown): Promise<WebSearchSettings> {
    const input = ConfigureWebSearchSchema.parse(raw);
    const previous = await this.profile();
    if ((previous?.revision ?? null) !== input.expectedRevision)
      throw new HoraeError('WEB_SEARCH_PROFILE_CONFLICT', 'The search provider setting changed');
    const credentialRef = input.apiKey ? await this.vault.put(input.apiKey) : null;
    let next: WebSearchProfile;
    try {
      next = await this.client.request('network.configureSearch', {
        expectedRevision: input.expectedRevision,
        credentialRef,
      });
    } catch (error) {
      const observed = await this.profile().catch(() => undefined);
      if (
        !observed ||
        observed.revision !== (input.expectedRevision ?? 0) + 1 ||
        observed.credentialRef !== credentialRef
      ) {
        if (credentialRef && observed !== undefined && observed?.credentialRef !== credentialRef)
          this.vault.remove(credentialRef);
        throw error;
      }
      next = observed;
    }
    if (previous?.credentialRef && previous.credentialRef !== next.credentialRef)
      this.vault.remove(previous.credentialRef);
    return this.view(next);
  }
}
