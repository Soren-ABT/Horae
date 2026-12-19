import type { ContextHistory } from './context-history.js';
import type { ContextMaterial } from './context-materials.js';
import { messageRow, omittedMessageRow, omittedToolRow, toolRow } from './context-history-rows.js';
import { packetBytes } from './context-user-window.js';

type Message = ContextHistory['messages'][number];
type Tool = ContextHistory['toolResults'][number];

/** Cost of moving one item from a directory (possibly on another page) to
 * its full array. Both the metadata and the native JSON escaping count. */
function historyRows<T extends Message | Tool>(
  material: ContextMaterial,
  selected: Set<string>,
  directory: T[],
  identity: (item: T) => string,
  full: (item: T) => unknown,
  pointer: (item: T) => unknown,
) {
  const visible = new Set(directory.map(identity).filter((id) => !selected.has(id)));
  const seen = new Set<string>();
  return (item: T, room: number) => {
    const id = identity(item);
    if (selected.has(id) || seen.has(id)) return;
    seen.add(id);
    const listed = visible.has(id);
    const credit = listed ? packetBytes(material, JSON.stringify(pointer(item))) : 0;
    const body = 'text' in item ? item.text : item.content;
    const allowance = room + credit + 1;
    if (body.length > allowance || Buffer.byteLength(body) > allowance) return;
    const cost = packetBytes(material, JSON.stringify(full(item))) - credit;
    return {
      cost,
      include(room: number) {
        const delta = cost + Number(selected.size > 0) - Number(listed && visible.size > 1);
        if (delta > room) return;
        selected.add(id);
        visible.delete(id);
        return delta;
      },
      undo() {
        selected.delete(id);
        if (listed) visible.add(id);
      },
    };
  };
}

/** Only previously disclosable observations reach this point. A write matching
 * the active head is particularly useful when later reads would displace its
 * receipt. Do not promote an old revision to evidence of the current contents. */
function currentWrite(material: ContextMaterial, history: ContextHistory) {
  const workspace = material.input.workspace;
  if (workspace?.state !== 'ACTIVE') return;
  return history.toolResults.findLast(
    (tool) =>
      tool.name === 'workspace.edit' &&
      tool.status === 'OK' &&
      tool.workspaceId === workspace.id &&
      tool.snapshotId === workspace.snapshotId &&
      tool.resultRevisionHash === workspace.revisionHash &&
      tool.authorizationVersion === workspace.authorizationVersion,
  );
}

export function selectOptionalHistory(
  material: ContextMaterial,
  history: ContextHistory,
  recent: Message[],
  available: number,
) {
  const { selected, selectedTools, assistantHistory, toolResults } = history;
  const message = historyRows(
    material,
    selected,
    history.messageIndex.filter((m) => m.role === 'assistant'),
    (m) => m.id,
    (m) => messageRow(material, m),
    (m) => omittedMessageRow(material, history, m),
  );
  const tool = historyRows(
    material,
    selectedTools,
    history.toolIndex,
    (t) => t.requestId,
    (t) => toolRow(material, history, t),
    (t) => omittedToolRow(material, history, t),
  );
  type Item = NonNullable<ReturnType<typeof message>>;
  const chosen: Array<{ item: Item; cost: number }> = [];
  const deferred: Item[] = [];
  let room = available;
  const accept = (item: Item) => {
    const cost = item.include(room);
    if (cost === undefined) return;
    room -= cost;
    chosen.push({ item, cost });
  };
  // A large optional read gets a second chance after the recent exchange and
  // smaller results. This is an ordering preference, not a per-tool hard cap.
  const offer = (item: Item | undefined) => {
    if (!item) return;
    if (item.cost > available / 3) deferred.push(item);
    else accept(item);
  };
  const write = currentWrite(material, history);
  if (write) offer(tool(write, room));
  for (const m of recent) offer(message(m, room));
  for (let i = 1; i <= Math.max(assistantHistory.length, toolResults.length); i++) {
    const m = assistantHistory.at(-i),
      t = toolResults.at(-i);
    if (m) offer(message(m, room));
    if (t) offer(tool(t, room));
  }
  for (const item of deferred) accept(item);
  // A complete exchange needs no summary reserve. When messages are missing,
  // make room for the digest by withdrawing only low-priority optional rows.
  if (selected.size < history.messages.length) {
    const reserve = Math.min(16 * 1024, Math.floor(available / 6));
    while (chosen.length && room < reserve) {
      const { item, cost } = chosen.at(-1)!;
      if (chosen.length <= 2 || (cost > reserve && room >= 2048)) break;
      chosen.pop();
      item.undo();
      room += cost;
    }
  }
  return chosen;
}
