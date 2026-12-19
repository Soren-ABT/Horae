/** Count-based chats can use a provider's dated snapshot of an explicitly requested alias. */
function sameModel(requested: string, reported: unknown, priced: boolean) {
  if (reported === requested) return true;
  if (priced || typeof reported !== 'string' || /-\d{4}-?\d{2}-?\d{2}$/.test(requested))
    return false;
  const name = requested.replace(/-latest$/, '');
  return (
    reported.startsWith(name + '-') &&
    /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(reported.slice(name.length + 1))
  );
}
export function responseScopeMatches(
  provider: string,
  model: string,
  events: unknown[],
  unit: 'microUSD' | 'modelCalls',
  requestShape?: string,
): boolean {
  let identity = false;
  let standardTier = false;
  const priced = unit === 'microUSD';
  for (const value of events) {
    if (!value || typeof value !== 'object') continue;
    const envelope = value as Record<string, unknown>;
    if (envelope.type !== 'native' || !envelope.raw || typeof envelope.raw !== 'object') continue;
    const raw = envelope.raw as Record<string, unknown>;
    if (requestShape === 'embedding-v1' && provider === 'openai') {
      if (raw.object !== 'list' || raw.model !== model) return false;
      identity = true;
      standardTier = true;
      continue;
    }
    if (
      provider === 'openai' &&
      ['response.completed', 'response.incomplete', 'response.failed'].includes(String(raw.type))
    ) {
      const response = raw.response as Record<string, unknown> | undefined;
      if (
        !sameModel(model, response?.model, priced) ||
        (priced && response?.service_tier !== 'default')
      )
        return false;
      identity = true;
      standardTier = true;
    } else if (provider === 'anthropic' && raw.type === 'message_start') {
      const message = raw.message as Record<string, unknown> | undefined;
      if (!sameModel(model, message?.model, priced)) return false;
      identity = true;
      // The legacy monetary parser separately checks speed/tier in merged native usage.
      standardTier = true;
    } else if (provider === 'google') {
      if (raw.modelVersion !== undefined) {
        if (!sameModel(model, raw.modelVersion, priced)) return false;
        identity = true;
      }
      const usage = raw.usageMetadata as Record<string, unknown> | undefined;
      if (usage?.serviceTier !== undefined) {
        if (priced && usage.serviceTier !== 'standard') return false;
        standardTier = true;
      }
    }
  }
  return identity && (!priced || standardTier);
}
