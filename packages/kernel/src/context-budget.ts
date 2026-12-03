import {
  CONTEXT_NAVIGATION_BYTES,
  CONTEXT_NAVIGATION_POLICY,
  CONTEXT_NAVIGATION_PREVIEW_BYTES,
  contextNavigationCard,
  type ContextNavigationManifest,
  type ContextNavigationSource,
} from './context-navigation.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';

function allocateNavigation(
  material: ContextMaterial,
  history: ContextHistory,
  prompt: string,
  render: () => string,
) {
  const { input, maxBytes } = material;
  const { selectedTools, selected, messageIndex, toolIndex, messageNavigation, toolNavigation } =
    history;
  const withoutNavigationBytes = Buffer.byteLength(prompt);
  const navigation: ContextNavigationManifest = {
    policyVersion: CONTEXT_NAVIGATION_POLICY,
    maxAddedBytes: CONTEXT_NAVIGATION_BYTES,
    addedBytes: 0,
    sources: [],
  };
  if (input.reasoning?.origin !== 'AUTO') {
    const messageSources: ContextNavigationSource[] = messageIndex
      .filter((message) => !selected.has(message.id))
      .map((message) => ({
        kind: 'message',
        id: message.id,
        artifactHash: message.artifactHash,
        text: message.text,
      }));
    const toolSources: ContextNavigationSource[] = toolIndex
      .filter((result) => !selectedTools.has(result.requestId))
      .map((result) => ({
        kind: 'tool',
        id: result.requestId,
        artifactHash: result.resultArtifactHash,
        text: result.content,
      }));
    // Keep both existing page orders and alternate types so neither directory
    // monopolizes the optional byte allowance. This is not relevance ranking.
    for (let i = 0; i < Math.max(messageSources.length, toolSources.length); i++) {
      for (const source of [messageSources[i], toolSources[i]]) {
        if (!source) continue;
        const cards = source.kind === 'message' ? messageNavigation : toolNavigation;
        for (const limit of [CONTEXT_NAVIGATION_PREVIEW_BYTES, 128, 64, 0]) {
          const card = contextNavigationCard(source, limit);
          cards.set(source.id, card);
          const next = render();
          const size = Buffer.byteLength(next);
          if (size <= maxBytes && size - withoutNavigationBytes <= CONTEXT_NAVIGATION_BYTES) {
            prompt = next;
            navigation.sources.push({
              kind: source.kind,
              id: source.id,
              sourceArtifactHash: card.sourceArtifactHash,
              sourceTextHash: card.sourceTextHash,
              sourceBytes: card.sourceBytes,
              previewBytes: card.previewBytes,
              previewHash: card.previewHash,
              complete: card.complete,
            });
            break;
          }
          cards.delete(source.id);
        }
      }
    }
    navigation.addedBytes = Buffer.byteLength(prompt) - withoutNavigationBytes;
  }
  return { prompt, navigation };
}
/** Never evict required originals. Optional procedures, recent products and navigation follow in order. */
export function allocateContext(
  material: ContextMaterial,
  history: ContextHistory,
  render: () => string,
) {
  const { input, maxBytes } = material;
  const { toolResults, selectedTools, messages, selected } = history;
  let prompt = render();
  while (Buffer.byteLength(prompt) > maxBytes && input.procedures?.cards.length) {
    input.procedures.cards.pop();
    prompt = render();
  }
  while (Buffer.byteLength(prompt) > maxBytes && input.procedures?.receipts.length) {
    input.procedures.receipts.shift();
    prompt = render();
  }
  if (Buffer.byteLength(prompt) > maxBytes)
    throw new HoraeError(
      'CONTEXT_LIMIT',
      'Required goal, constraints, user instructions or requested recall exceed the context allocation; nothing was silently dropped',
    );
  for (const result of toolResults.slice(-3).reverse()) {
    if (selectedTools.has(result.requestId)) continue;
    selectedTools.add(result.requestId);
    const next = render();
    if (Buffer.byteLength(next) > maxBytes) {
      selectedTools.delete(result.requestId);
      break;
    }
    prompt = next;
  }
  const { assistantHistory } = history;
  const recent = assistantHistory.slice(-3).reverse();
  if (input.historySelector === 'RELEVANT' && assistantHistory.length > 3) {
    const terms = [
      ...new Set(input.root.goal.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []),
    ].slice(0, 32);
    // Newest first preserves the sequence tie-break without sorting historical messages.
    let bestScore = -1;
    for (let i = assistantHistory.length - 3; i >= 0; i--) {
      const candidate = assistantHistory[i]!;
      const body = candidate.text.toLocaleLowerCase();
      const score = terms.reduce((total, term) => total + Number(body.includes(term)), 0);
      if (score <= bestScore) continue;
      recent[2] = candidate;
      bestScore = score;
      if (score === terms.length) break;
    }
  }
  for (const message of recent) {
    if (selected.has(message.id)) continue;
    selected.add(message.id);
    const next = render();
    if (Buffer.byteLength(next) > maxBytes) {
      selected.delete(message.id);
      break;
    }
    prompt = next;
  }
  const navigated = allocateNavigation(material, history, prompt, render);
  prompt = navigated.prompt;
  const includedMessageIds = messages
    .filter((message) => selected.has(message.id))
    .map((m) => m.id);
  const omittedMessageIds = messages
    .filter((message) => !selected.has(message.id))
    .map((m) => m.id);
  return { prompt, navigation: navigated.navigation, includedMessageIds, omittedMessageIds };
}
export type ContextAllocation = ReturnType<typeof allocateContext>;
