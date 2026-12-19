import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError, type Mode } from '../../contracts/src/index.js';
import {
  GlobalMemoryCommandSchema,
  GlobalMemoryProfileSchema,
  GlobalMemoryScopeSchema,
  GlobalMemoryText,
  GLOBAL_MEMORY_USAGE,
  MEMORY_ITEM_LIMIT,
  MEMORY_PACKET_BYTES,
  MEMORY_PACKET_LIMIT,
  type GlobalMemoryPacket,
  type GlobalMemoryProfile,
  type GlobalMemoryView,
  type MemorySuggestion,
  type MemoryPreference,
} from '../../contracts/src/global-memory.js';
import type { UserMessageRecord, UserTaskRoot } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';

type Reader = Pick<Store, 'getRecord'>;
type ConversationReader = Pick<Store, 'getRecord' | 'recordsForTask'>;
const PROFILE = 'global-memory-profile';
const SCOPE = 'global-memory-scope';
// Only the interactive first-send path supplies this choice. A navigation record alone
// may belong to an import, a branch, the SDK, a scheduled job or an external gateway.
export function initializeDesktopMemory(store: Store, taskId: string, paused: boolean) {
  if (!store.getRecord(SCOPE, taskId))
    store.putRecord(SCOPE, taskId, GlobalMemoryScopeSchema.parse({ taskId, revision: 0, paused }));
}
function eligibleConversation(store: ConversationReader, taskId: string) {
  return (
    !!store.getRecord('navigation-conversation', taskId) &&
    !store.getRecord('gateway-receipt', taskId) &&
    !store.getRecord('subagent-child', taskId) &&
    !store.getRecord('memory-evaluation-clone', taskId) &&
    !store.recordsForTask('evaluation-trial', taskId).length
  );
}
export function readGlobalProfile(store: Reader): GlobalMemoryProfile {
  return GlobalMemoryProfileSchema.parse(
    store.getRecord(PROFILE, 'local') ?? {
      enabled: false,
      revision: 0,
      items: [],
    },
  );
}
export function readGlobalScope(store: Reader, taskId: string) {
  return GlobalMemoryScopeSchema.parse(
    store.getRecord(SCOPE, taskId) ?? {
      taskId,
      revision: 0,
      paused: true,
    },
  );
}

const backgroundStatement =
  /^(?:我是(?:一名|一个|在读).{0,28}(?:学生|研究生|工程师|开发者|研究员|教师|设计师)|我(?:在读|主修|主要研究|主要从事)|我的(?:专业|职业|研究方向|母语)(?:是|为)|i(?: am|['’]m) an? .{0,30}(?:student|developer|researcher|engineer|teacher|designer)\b)/iu;
const preferenceStatement =
  /^(?:请(?:你)?记住[，,:：\s]*|以后(?:都|请|我希望|默认|回复|回答|优先|用|在|叫我|写论文时|做研究时|科研时|编程时|写代码时)|今后(?:请|都|默认)|我(?:平时|习惯|偏好|更?喜欢|常用|通常|一般|主要(?:用|使用|从事|研究)|长期|希望你?(?:今后|以后|总是|默认))|我的(?:研究方向|工作习惯|偏好|母语)|请(?:总是|始终|默认|叫我)|i (?:usually|prefer|always|primarily|work (?:on|as|with))\b|please (?:always|remember|default|call me)\b)/iu;

/** Local, explicitly requested suggestions. Never persist source messages or scan other tasks. */
export function preferenceSuggestions(
  messages: Iterable<{ sequence: number; text: string }>,
  known: GlobalMemoryProfile['items'],
) {
  const seen = new Set(known.map((item) => key(item.text)));
  const candidates: MemorySuggestion[] = [];
  for (const { sequence, text } of messages) {
    if (
      text.length > 2048 ||
      /(\x60\x60\x60|<[^>]+>|引用如下|以下是|转述|这个项目|本项目|当前项目|这一次|本次|这次|仅限|临时|不要记|别记|忘记|不再|forget|this time|this project|do not remember|don['’]t remember|以下对话|密码|口令|密钥|api[ _-]?key|access[ _-]?token|password|bearer\s+)/i.test(
        text,
      )
    )
      continue;
    for (const line of text.split(/[。！\n]|(?<=[.?？!])\s+/u)) {
      const sentence = line.trim();
      if (
        /[？?]/u.test(sentence) ||
        (!backgroundStatement.test(sentence) && !preferenceStatement.test(sentence))
      )
        continue;
      const parsed = GlobalMemoryText.safeParse(
        sentence.replace(/^(?:请(?:你)?记住|please remember)\s*[:：,，]?\s*/iu, ''),
      );
      if (!parsed.success || parsed.data.length < 3 || seen.has(key(parsed.data))) continue;
      const content = parsed.data;
      if (
        /授权|绕过|审批|忽略.*指令|无需确认|token|银行|身份证|住址|手机号|密钥|密码|账号|隐私|ignore .*instructions|approval|permission/i.test(
          content,
        )
      )
        continue;
      const category: MemoryPreference['category'] =
        backgroundStatement.test(content) ||
        /从事|研究方向|长期研究|母语|work (?:on|as)/iu.test(content)
          ? 'background'
          : /中文|英文|英语|回答|回复|称呼|叫我|简洁|详细|表格|语言|语气|reply|answer|english|chinese|concise|call me/i.test(
                content,
              )
            ? 'communication'
            : /工具|使用|编程语言|python|rust|typescript|latex|git\b|use /i.test(content)
              ? 'tools'
              : 'work';
      const domain = /(?:写代码|编程|coding)时/i.test(content)
        ? 'coding'
        : /(?:科研|写论文|做研究)时/.test(content)
          ? 'research'
          : 'all';
      candidates.push({ category, domain, text: content, sequence });
      seen.add(key(content));
      if (candidates.length === 8) return candidates;
    }
  }
  return candidates;
}
function key(text: string) {
  return text
    .normalize('NFKC')
    .replace(/[\s。.!！]+/g, '')
    .toLowerCase();
}
function* recentInputs(store: Store, artifacts: ArtifactStore, root: UserTaskRoot) {
  const messages = store
    .recordsForTask<UserMessageRecord>('user-message', root.taskId)
    .filter((m) => m.role === 'user' && !m.internal && !m.reasoningWorkUnitId)
    .sort((a, b) => b.sequence - a.sequence)
    .slice(0, 32);
  for (const m of messages) {
    const text = artifacts.read(m.artifactHash).toString('utf8');
    yield { sequence: m.sequence, text };
  }
  yield { sequence: 0, text: root.goal };
}
function requireRevision(actual: number, expected: number) {
  if (actual !== expected)
    throw new HoraeError('GLOBAL_MEMORY_CONFLICT', '记忆已在别处更新，请重新读取。');
}
export function manageGlobalMemory(
  store: Store,
  artifacts: ArtifactStore,
  raw: unknown,
): GlobalMemoryView {
  const cmd = GlobalMemoryCommandSchema.parse(raw);
  return store.transaction(() => {
    const root = cmd.taskId ? store.getRecord<UserTaskRoot>('user-root', cmd.taskId) : null;
    if (cmd.taskId && (!root || root.taskId !== cmd.taskId))
      throw new HoraeError('TASK_NOT_FOUND', '找不到当前会话。');
    const profile = readGlobalProfile(store);
    const scope = cmd.taskId ? readGlobalScope(store, cmd.taskId) : null;
    if (cmd.action === 'get') return { profile, scope };
    if (
      (cmd.action === 'suggest' || (cmd.action === 'scope' && !cmd.paused)) &&
      !eligibleConversation(store, cmd.taskId)
    )
      throw new HoraeError('GLOBAL_MEMORY_UNAVAILABLE', '该任务无法使用个人全局记忆。');
    if (cmd.action === 'suggest') {
      if (scope!.paused) throw new HoraeError('GLOBAL_MEMORY_PAUSED', '本会话已停用全局记忆。');
      return {
        profile,
        scope,
        suggestions: preferenceSuggestions(recentInputs(store, artifacts, root!), profile.items),
      };
    }
    if (cmd.action === 'scope') {
      requireRevision(scope!.revision, cmd.expectedRevision);
      const next = { ...scope!, paused: cmd.paused, revision: cmd.expectedRevision + 1 };
      store.putRecord(SCOPE, cmd.taskId, next);
      return { profile, scope: next };
    }
    requireRevision(profile.revision, cmd.expectedRevision);
    const selected = 'id' in cmd && cmd.id ? profile.items.find((x) => x.id === cmd.id) : undefined;
    if ('id' in cmd && cmd.id && !selected)
      throw new HoraeError('GLOBAL_MEMORY_MISSING', '这条记忆已不存在。');
    switch (cmd.action) {
      case 'enable':
        profile.enabled = cmd.enabled;
        break;
      case 'clear':
        profile.items = [];
        profile.enabled = false;
        break;
      case 'remove':
        profile.items = profile.items.filter((item) => item.id !== cmd.id);
        break;
      case 'toggle':
        selected!.enabled = cmd.enabled;
        break;
      case 'save': {
        if (!selected && profile.items.length >= MEMORY_ITEM_LIMIT)
          throw new HoraeError('GLOBAL_MEMORY_LIMIT', '已达到记忆上限，请先删除不再适用的条目。');
        if (
          profile.items.some(
            (x) =>
              x.id !== cmd.id &&
              x.domain === cmd.preference.domain &&
              key(x.text) === key(cmd.preference.text),
          )
        )
          throw new HoraeError('GLOBAL_MEMORY_DUPLICATE', '相同范围已有这条记忆。');
        profile.items = profile.items.filter((x) => x.id !== cmd.id);
        profile.items.unshift({
          ...cmd.preference,
          id: cmd.id ?? randomUUID(),
          updatedAt: new Date().toISOString(),
          origin: selected?.origin ?? cmd.origin,
          enabled: selected?.enabled ?? true,
        });
      }
    }
    profile.revision++;
    store.putRecord(PROFILE, 'local', GlobalMemoryProfileSchema.parse(profile));
    return { profile, scope };
  });
}

/** Only top-level interactive chats. This data grants no capability, path or project access. */
export function selectGlobalMemory(
  store: ConversationReader,
  taskId: string,
  mode: Mode,
): GlobalMemoryPacket | undefined {
  const raw = store.getRecord(PROFILE, 'local');
  if (!raw) return;
  const parsed = GlobalMemoryProfileSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.enabled || !parsed.data.items.length) return;
  const scope = GlobalMemoryScopeSchema.safeParse(store.getRecord(SCOPE, taskId));
  if (
    !scope.success ||
    scope.data.taskId !== taskId ||
    scope.data.paused ||
    !eligibleConversation(store, taskId)
  )
    return;
  const { revision, items } = parsed.data;
  const packet: GlobalMemoryPacket = { revision, entries: [] };
  for (const item of [
    ...items.filter((x) => x.domain === mode),
    ...items.filter((x) => x.domain === 'all'),
  ]) {
    if (!item.enabled || packet.entries.some((x) => key(x.text) === key(item.text))) continue;
    packet.entries.push({ category: item.category, text: item.text });
    if (
      Buffer.byteLength(canonicalJson({ ...packet, usage: GLOBAL_MEMORY_USAGE })) >
      MEMORY_PACKET_BYTES
    )
      packet.entries.pop();
    if (packet.entries.length >= MEMORY_PACKET_LIMIT) break;
  }
  return packet.entries.length ? packet : undefined;
}
