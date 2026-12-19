import type { BrowserWaitCondition } from '../../../../packages/contracts/src/browser.js';

export interface BrowserObservation {
  matched: boolean;
  detail: string;
  documentId: string;
  url: string;
}
export function observeCondition(
  origin: string,
  condition: BrowserWaitCondition,
): BrowserObservation;
