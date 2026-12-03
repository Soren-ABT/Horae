import {
  BrowserClaimInputSchema,
  BrowserSettleInputSchema,
} from '../../../contracts/src/browser.js';
import { z } from 'zod';
export interface BrowserPorts {
  browserClaim: (input: { waitMs: number }) => Promise<unknown>;
  browserSettle: (input: z.infer<typeof BrowserSettleInputSchema>) => Promise<void>;
}
async function handleBrowserClaim(ports: BrowserPorts, raw: unknown): Promise<unknown> {
  return ports.browserClaim(BrowserClaimInputSchema.parse(raw));
}
async function handleBrowserSettle(ports: BrowserPorts, raw: unknown): Promise<unknown> {
  await ports.browserSettle(BrowserSettleInputSchema.parse(raw));
  return true;
}
export const BrowserEndpoints = {
  'desktop.browserClaim': handleBrowserClaim,
  'desktop.browserSettle': handleBrowserSettle,
};
