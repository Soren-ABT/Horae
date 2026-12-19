import {
  factoryDocument,
  factoryRef,
  rememberDocument,
  readAgentMd,
} from './agent-md-documents.js';
export { builtinModeGuide, readAgentMd, runAgentMdSources } from './agent-md-documents.js';
import {
  AGENT_MD_INLINE_BYTES,
  AgentMdCommandSchema,
  AgentMdRefSchema,
  type AgentMdPreferences,
  type AgentMdRef,
  type AgentMdSettings,
} from '../../contracts/src/agent-md.js';
import { HoraeError } from '../../contracts/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { agentMdSummary, parseAgentMd, type AgentMdDocument } from './agent-md-parser.js';
import { validateAlwaysPacket } from './agent-md-packet.js';

import {
  changeChapter,
  combinedPersonal,
  customizeFactory,
  preferenceDocument,
  type ChapterEdit,
} from './agent-md-customization.js';
import { agentMdPacket, selectAgentMd, validateAgentMdScopes } from './agent-md-context.js';

type ReadStore = Pick<Store, 'getRecord'>;
type ReadArtifacts = Pick<ArtifactStore, 'read'>;
interface Profile {
  revision: number;
  enabled: boolean;
  chapters?: ChapterEdit[];
  preferences?: AgentMdPreferences;
  builtin: AgentMdRef | null;
  personal: AgentMdRef | null;
}
const initial: Profile = { revision: 0, enabled: true, builtin: null, personal: null };
const previews = new WeakMap<ReadArtifacts, { content: string; doc: AgentMdDocument }>();
function profile(store: ReadStore) {
  return store.getRecord<Profile>('agentmd-profile', 'default') ?? initial;
}
type Layer = { ref: AgentMdRef; doc: AgentMdDocument };
function effective(p: Profile, artifacts: ReadArtifacts) {
  const factory = customizeFactory(factoryDocument(), p.builtin ? [] : (p.chapters ?? []));
  const builtin: Layer = p.builtin
    ? { ref: p.builtin, doc: readAgentMd(artifacts, p.builtin) }
    : { ref: { ...factoryRef(), hash: factory.document.hash }, doc: factory.document };
  const prefix = preferenceDocument(p.preferences ?? {});
  const raw = p.personal && readAgentMd(artifacts, p.personal);
  const doc = prefix && raw ? combinedPersonal(prefix, raw) : (prefix ?? raw);
  const personal: Layer | null = doc
    ? {
        doc,
        ref: {
          origin: 'personal',
          name: p.personal?.name ?? '个人偏好',
          hash: doc.hash,
          ...(prefix && raw ? { preferenceBytes: prefix.bytes.length } : {}),
        },
      }
    : null;
  return {
    builtin,
    personal,
    chapters: p.builtin ? undefined : factory.chapters,
    layers: [builtin, ...(p.enabled && personal ? [personal] : [])],
  };
}
function validateLayers(docs: Layer[]) {
  const rules = docs.flatMap(({ doc }) => [...doc.sections.values()]);
  const always = rules
    .filter((s) => s.rule.load === 'always')
    .reduce((n, s) => n + s.end - s.start, 0);
  if (
    always > AGENT_MD_INLINE_BYTES ||
    rules.some((s) => s.rule.load === 'when' && always + s.end - s.start > AGENT_MD_INLINE_BYTES)
  )
    throw new HoraeError(
      'AGENT_MD_REQUIRED_LIMIT',
      '两层的常驻内容与单条匹配规则已超过 16 KiB。请缩短正文或将详细材料设为 reference。',
    );
  validateAlwaysPacket(docs);
}
export function freezeAgentMd(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  runId: string,
  experimentSources?: AgentMdRef[],
) {
  if (store.getRecord('agentmd-run', runId)) return;
  let sources: AgentMdRef[];
  if (experimentSources) {
    sources = experimentSources.map((ref) => AgentMdRefSchema.parse(ref));
    if (
      sources[0]?.origin !== 'builtin' ||
      sources.length > 2 ||
      (sources[1] && sources[1].origin !== 'personal')
    )
      throw new HoraeError('AGENT_MD_INVALID', '试验必须使用默认层和可选的个人层。');
    const docs = sources.map((ref) => ({ ref, doc: readAgentMd(artifacts, ref) }));
    validateLayers(docs);
    for (const { doc } of docs) artifacts.put(doc.bytes);
  } else {
    const p = profile(store);
    if (!p.chapters?.length && !Object.values(p.preferences ?? {}).some(Boolean)) {
      if (!p.builtin) artifacts.put(factoryDocument().bytes);
      sources = [p.builtin ?? factoryRef(), ...(p.enabled && p.personal ? [p.personal] : [])];
    } else {
      const { layers } = effective(p, artifacts);
      validateLayers(layers);
      sources = layers.map(({ ref, doc }) => {
        artifacts.put(doc.bytes);
        return ref;
      });
    }
  }
  store.putRecord('agentmd-run', runId, { taskId, runId, sources });
}
/** Only settings commands mutate the two layers. Task and tool reads take frozen references. */
export function manageAgentMd(
  store: Store,
  artifacts: ArtifactStore,
  raw: unknown,
): AgentMdSettings {
  const cmd = AgentMdCommandSchema.parse(raw);
  let imported: AgentMdDocument | null = null;
  if (cmd.action === 'preview' || cmd.action === 'save') {
    const preview = previews.get(artifacts);
    imported = preview?.content === cmd.content ? preview.doc : parseAgentMd(cmd.content);
    if (cmd.action === 'preview') previews.set(artifacts, { content: cmd.content, doc: imported });
  }
  let p = profile(store);
  if ('expectedRevision' in cmd) {
    p = store.transaction(() => {
      const previous = profile(store);
      if (previous.revision !== cmd.expectedRevision)
        throw new HoraeError('AGENT_MD_CONFLICT', '设置已在别处更新，请刷新后重试');
      const next = { ...previous, revision: previous.revision + 1 };
      if (cmd.action === 'save') {
        const hash = artifacts.put(imported!.bytes).hash;
        next[cmd.origin] =
          cmd.origin === 'builtin' && hash === factoryRef().hash
            ? null
            : { origin: cmd.origin, name: cmd.name, hash };
        rememberDocument(artifacts, imported!);
        if (
          cmd.origin === 'personal' &&
          !previous.personal &&
          !Object.values(previous.preferences ?? {}).some(Boolean)
        )
          next.enabled = true;
        if (cmd.origin === 'builtin') delete next.chapters;
      } else if (cmd.action === 'preferences') {
        next.preferences = cmd.preferences;
        if (!previous.personal && !Object.values(previous.preferences ?? {}).some(Boolean))
          next.enabled = true;
      } else if (cmd.action === 'chapter') {
        if (previous.builtin)
          throw new HoraeError('AGENT_MD_CONFLICT', '整份自定义手册不能同时使用出厂章节覆盖。');
        next.chapters = changeChapter(factoryDocument(), previous.chapters ?? [], cmd);
      } else if (cmd.action === 'restore') {
        next.builtin = null;
        delete next.chapters;
      } else if (cmd.action === 'remove') next.personal = null;
      else next.enabled = cmd.enabled;
      const { layers } = effective(next, artifacts);
      validateLayers(layers);
      if (
        next.chapters?.length ||
        (next.enabled && Object.values(next.preferences ?? {}).some(Boolean))
      )
        validateAgentMdScopes(layers);
      store.putRecord('agentmd-profile', 'default', next);
      return next;
    });
    if (cmd.action === 'save' && imported && p[cmd.origin]?.hash === imported.hash) {
      previews.delete(artifacts);
    }
  }
  const { builtin, personal: combined, chapters, layers } = effective(p, artifacts);
  const personal = p.personal;
  const editor = cmd.action === 'read' ? (cmd.origin === 'builtin' ? builtin.ref : personal) : null;
  let simulation: AgentMdSettings['simulation'];
  if (cmd.action === 'simulate') {
    const source = { read: (hash: string) => layers.find((l) => l.doc.hash === hash)!.doc.bytes };
    const selection = selectAgentMd(
      layers.map((l) => l.ref),
      source,
      cmd,
    );
    const signals = selection.manifest.selector?.signals ?? [];
    const loaded = selection.manifest.loaded.map((c, i) => ({
      id: c.id,
      title: c.title,
      origin: c.origin,
      reason: c.reason,
      content: selection.bodies[i]!,
    }));
    const defaults = new Set(loaded.filter((c) => c.origin === 'builtin').map((c) => c.id));
    simulation = {
      signals,
      loaded,
      bodyBytes: Buffer.byteLength(selection.bodies.join('')),
      packetBytes: Buffer.byteLength(JSON.stringify(agentMdPacket(selection))),
      referenceCount: selection.manifest.references.length,
      duplicates: loaded
        .filter((c) => c.origin === 'personal' && defaults.has(c.id))
        .map((c) => c.id),
    };
  }
  return {
    revision: p.revision,
    enabled: p.enabled,
    ...(simulation ? { simulation } : {}),
    ...(chapters ? { chapters } : {}),
    preferences: p.preferences ?? {},
    builtinModified: !!p.builtin || !!p.chapters?.length,
    builtin: agentMdSummary(builtin.doc, builtin.ref.name),
    ...(combined ? { effectivePersonal: agentMdSummary(combined.doc, combined.ref.name) } : {}),
    personal: personal && agentMdSummary(readAgentMd(artifacts, personal), personal.name),
    ...(editor
      ? {
          editor: {
            name: editor.name,
            content: (editor.origin === 'builtin'
              ? builtin.doc
              : readAgentMd(artifacts, editor)
            ).bytes.toString('utf8'),
          },
        }
      : {}),
    ...(cmd.action === 'preview' ? { preview: agentMdSummary(imported!, cmd.name) } : {}),
  };
}
