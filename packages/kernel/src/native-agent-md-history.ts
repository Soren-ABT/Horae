// Previously issued prompts stay intact in artifact storage. Only the provider replay view drops
// the old editable instructions. User messages and tool observations keep their original contents.
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* Historical sessions may contain ordinary text. */
  }
  return undefined;
}

function withoutPacketAgentMd(text: string, taskId: string): string {
  const packet = jsonObject(text);
  if (
    !packet ||
    packet.taskId !== taskId ||
    !('rootAuthority' in packet || packet.readOnly === true)
  )
    return text;
  const layerData = packet.agentMd;
  if (
    !layerData ||
    typeof layerData !== 'object' ||
    !('layers' in layerData) ||
    !Array.isArray(layerData.layers)
  )
    return text;
  delete packet.agentMd;
  return JSON.stringify(packet);
}
function previousPacket(text: string, taskId: string): string {
  const begin = '\nBEGIN_SCOPED_REASONING_PACKET\n',
    end = '\nEND_SCOPED_REASONING_PACKET';
  if (!text.trimEnd().endsWith(end.trimStart())) return withoutPacketAgentMd(text, taskId);
  const start = text.indexOf(begin),
    finish = text.lastIndexOf(end);
  if (start < 0 || finish <= start) return text;
  const body = text.slice(start + begin.length, finish);
  const projected = withoutPacketAgentMd(body, taskId);
  return projected === body
    ? text
    : text.slice(0, start + begin.length) + projected + text.slice(finish);
}
export function historicalAgentMdPrompt(text: string, taskId: string): string {
  if (!text.includes('agentMd')) return text;
  // A retired-history envelope holds one serialized current request and a separate audit trail.
  const outer =
    text.startsWith('{') && text.includes('retiredHistory') ? jsonObject(text) : undefined;
  if (
    outer &&
    typeof outer.currentPacket === 'string' &&
    outer.retiredHistory &&
    typeof outer.retiredHistory === 'object' &&
    'authority' in outer.retiredHistory &&
    outer.retiredHistory.authority === 'public-history-extract-not-new-evidence'
  ) {
    const projected = previousPacket(outer.currentPacket, taskId);
    return projected === outer.currentPacket
      ? text
      : JSON.stringify({ ...outer, currentPacket: projected });
  }
  return previousPacket(text, taskId);
}
