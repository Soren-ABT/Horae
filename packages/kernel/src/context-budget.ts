import {
  CONTEXT_NAVIGATION_BYTES,
  CONTEXT_NAVIGATION_POLICY,
  CONTEXT_NAVIGATION_PREVIEW_BYTES,
  contextNavigationCard,
  type ContextNavigationManifest,
  type ContextNavigationSource,
} from './context-navigation.js';
import { HoraeError } from '../../contracts/src/index.js';
import { MAX_INSTRUCTION_MODULES } from '../../contracts/src/instructions.js';
import type { ContextMaterial } from './context-materials.js';
import type { ContextHistory } from './context-history.js';
import { extendHistory } from './context-history-digest.js';
import { fitReasoningHistory } from './reasoning-history-window.js';
import { fitUserHistory, packetBytes, shrinkDirectories } from './context-user-window.js';
import { withReadReminder } from './root-instructions.js';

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
    const summarized = new Set(history.digest?.entries.map((entry) => entry.id));
    const messageSources: ContextNavigationSource[] = messageIndex
      .filter(
        (message) =>
          message.role === 'assistant' && !selected.has(message.id) && !summarized.has(message.id),
      )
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
    let available = maxBytes - packetBytes(material, prompt);
    for (let i = 0; i < Math.max(messageSources.length, toolSources.length); i++) {
      for (const source of [messageSources[i], toolSources[i]]) {
        if (!source) continue;
        // Even a metadata-only card has three SHA-256 hex strings.
        if (Math.min(available, CONTEXT_NAVIGATION_BYTES - navigation.addedBytes) < 3 * 64) break;
        const cards = source.kind === 'message' ? messageNavigation : toolNavigation;
        for (const limit of [CONTEXT_NAVIGATION_PREVIEW_BYTES, 128, 64, 0]) {
          const card = contextNavigationCard(source, limit);
          // Each card adds exactly one property to an existing nonempty row.
          // Avoid re-encoding the entire request for every prefix length.
          const field = ',"navigation":' + JSON.stringify(card);
          const cost = packetBytes(material, field);
          const bytes = Buffer.byteLength(field);
          if (cost <= available && navigation.addedBytes + bytes <= CONTEXT_NAVIGATION_BYTES) {
            cards.set(source.id, card);
            available -= cost;
            navigation.addedBytes += bytes;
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
        }
      }
    }
    if (navigation.sources.length) {
      prompt = render();
      if (
        Buffer.byteLength(prompt) - withoutNavigationBytes !== navigation.addedBytes ||
        packetBytes(material, prompt) > maxBytes
      )
        throw new HoraeError('CONTEXT_LIMIT', 'Navigation exceeded its serialized allocation');
    }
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
  // Do not stringify an entire long transcript just to discover it cannot fit.
  const overfull =
    messages.reduce((bytes, m) => bytes + (m.role === 'user' ? Buffer.byteLength(m.text) : 0), 0) >
    maxBytes;
  let prompt = overfull ? '' : render();
  if ((overfull || packetBytes(material, prompt) > maxBytes) && input.personalMemory) {
    delete input.personalMemory;
    if (!overfull) prompt = render();
  }
  while ((overfull || packetBytes(material, prompt) > maxBytes) && input.procedures?.cards.length) {
    input.procedures.cards.pop();
    if (!overfull) prompt = render();
  }
  while (
    (overfull || packetBytes(material, prompt) > maxBytes) &&
    input.procedures?.receipts.length
  ) {
    input.procedures.receipts.shift();
    if (!overfull) prompt = render();
  }
  // A directory can exceed a small window on its own. Reduce only its page
  // size before shortening the user's history. No second output reserve here.
  if (input.adaptiveHistory && !overfull && packetBytes(material, prompt) > maxBytes)
    prompt = shrinkDirectories(material, history, render);
  // Older local answers can move to their own authenticated history. Prefer
  // that to shortening root instructions which fit without the local past.
  const frame = input.reasoning;
  const fitLocal = frame
    ? () => fitReasoningHistory(frame, maxBytes, render, (value) => packetBytes(material, value))
    : undefined;
  if (fitLocal && input.adaptiveHistory && !overfull && packetBytes(material, prompt) > maxBytes)
    prompt = fitLocal();
  if (overfull || packetBytes(material, prompt) > maxBytes)
    prompt = fitUserHistory(
      material,
      history,
      render,
      input.adaptiveHistory && overfull ? fitLocal : undefined,
    );
  if (fitLocal && !input.adaptiveHistory && packetBytes(material, prompt) > maxBytes)
    prompt = fitLocal();
  if (packetBytes(material, prompt) > maxBytes)
    throw new HoraeError(
      'CONTEXT_LIMIT',
      'Required goal, constraints, user instructions or requested recall exceed the context allocation; nothing was silently dropped',
    );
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
  if (!input.adaptiveHistory) {
    for (const result of toolResults.slice(-3).reverse()) {
      if (selectedTools.has(result.requestId)) continue;
      selectedTools.add(result.requestId);
      const next = render();
      if (packetBytes(material, next) > maxBytes) {
        selectedTools.delete(result.requestId);
        break;
      }
      prompt = next;
    }
    for (const message of recent) {
      if (selected.has(message.id)) continue;
      selected.add(message.id);
      const next = render();
      if (packetBytes(material, next) > maxBytes) {
        selected.delete(message.id);
        break;
      }
      prompt = next;
    }
  } else prompt = extendHistory(material, history, prompt, render, recent);
  // Advice must not displace required receipts, user input or the selected history.
  if (
    input.readPeriod &&
    !input.reasoning &&
    !input.reasoningAutoAdvisory &&
    material.template.modules.length < MAX_INSTRUCTION_MODULES
  ) {
    const original = material.template;
    material.template = withReadReminder(original, input.readPeriod);
    const advised = render();
    if (packetBytes(material, advised) <= maxBytes) prompt = advised;
    else material.template = original;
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
