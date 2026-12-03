import type {
  DesktopConfiguration,
  DesktopReadApi,
  DesktopReadInput,
  DesktopReadResult,
} from '../../../../packages/contracts/src/desktop-read.js';
import type { NavigationSnapshot } from '../../../../packages/contracts/src/navigation.js';

type HydratedDesktopPage = Omit<DesktopReadResult, 'navigation'> & {
  navigation: NavigationSnapshot;
};
interface Configuration {
  hash: string;
  value: DesktopConfiguration;
}

/** Window lifetime; no timers. Only confirmed replies can replace the single cached directory. */
export class DesktopReadClient {
  private configuration: Configuration | undefined;
  private sequence = 0;
  private confirmed = 0;
  constructor(private readonly api: DesktopReadApi) {}

  private async fetch(input: DesktopReadInput) {
    try {
      return { page: await this.api.readDesktop(input), reset: false };
    } catch (error) {
      if ((error as { code?: string }).code !== 'DESKTOP_NAVIGATION_CHANGED') throw error;
      const { cursor: _, ...firstPage } = input;
      return { page: await this.api.readDesktop(firstPage), reset: true };
    }
  }

  async read(
    input: DesktopReadInput,
  ): Promise<{ input: DesktopReadInput; page: HydratedDesktopPage; reset: boolean }> {
    const sequence = ++this.sequence,
      cached = this.configuration;
    let { page, reset } = await this.fetch({
      ...input,
      ...(cached?.hash ? { knownConfigurationHash: cached.hash } : {}),
    });
    if (page.navigation.projects === null && (!cached || cached.hash !== page.configurationHash)) {
      // A missing confirmation cannot be reconstructed as an empty directory.
      const { knownConfigurationHash: _, ...fullInput } = input;
      const fresh = await this.fetch(fullInput);
      page = fresh.page;
      reset ||= fresh.reset;
    }
    let configuration: DesktopConfiguration;
    if (page.navigation.projects === null) {
      if (!cached || cached.hash !== page.configurationHash)
        throw new Error('DESKTOP_CONFIGURATION_MISSING');
      configuration = cached.value;
    } else {
      configuration = {
        projects: page.navigation.projects,
        presets: page.navigation.presets,
        preferences: page.navigation.preferences,
      };
      if (sequence >= this.confirmed) {
        this.confirmed = sequence;
        this.configuration = { hash: page.configurationHash, value: configuration };
      }
    }
    return {
      input,
      page: {
        ...page,
        nextCursor: page.seekCursor ?? page.nextCursor,
        navigation: { ...configuration, conversations: page.navigation.conversations },
      },
      reset,
    };
  }
}
