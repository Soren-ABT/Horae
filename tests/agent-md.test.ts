import { afterEach, describe, expect, it } from 'vitest';
import {
  observedSignals,
  receiptObservation,
  type GuidanceObservation,
} from '../packages/kernel/src/agent-md-signals.js';
import type { AgentMdSignal } from '../packages/contracts/src/agent-md.js';
import type { AgentMdFrame } from '../packages/kernel/src/agent-md-context.js';
type AgentMdRole = AgentMdFrame['role'];
type AgentMdMode = AgentMdFrame['mode'];
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { agentMdPage, parseAgentMd } from '../packages/kernel/src/agent-md-parser.js';
import {
  freezeAgentMd,
  manageAgentMd,
  runAgentMdSources,
} from '../packages/kernel/src/agent-md-library.js';
import {
  agentMdEditRefreshRequired,
  agentMdPacket,
  inspectAgentMd,
  selectAgentMd,
} from '../packages/kernel/src/agent-md-context.js';
import { managerJobGuides } from '../packages/kernel/src/context-manager-instructions.js';
import { AGENT_MD_PACKET_BYTES } from '../packages/contracts/src/agent-md.js';
import { historicalAgentMdPrompt } from '../packages/kernel/src/native-agent-md-history.js';
import { SingleContextCompiler } from '../packages/kernel/src/single-context-compiler.js';
import { UltraContextCompiler } from '../packages/kernel/src/ultra-context-compiler.js';
import type { UserContextSource } from '../packages/kernel/src/user-context.js';
import type { AgentMdRef, AgentMdRule } from '../packages/contracts/src/agent-md.js';

const prefix = 'horae-agentmd-test-';
const resources: Array<{ directory: string; close: () => void }> = [];
afterEach(() => {
  for (const { directory, close } of resources.splice(0)) {
    close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith(prefix)
    )
      throw Error('unexpected test path');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function storage() {
  const directory = mkdtempSync(join(tmpdir(), prefix)),
    artifacts = new ArtifactStore(directory);
  let store = openStore(directory);
  resources.push({ directory, close: () => store.close() });
  return {
    get store() {
      return store;
    },
    artifacts,
    reopen() {
      store.close();
      store = openStore(directory);
    },
  };
}
function v1(...items: Array<[AgentMdRule, string]>) {
  return [
    '<!-- horae-agentmd:1 -->',
    '# 测试手册',
    ...items.flatMap(([rule, body]) => [
      '## ' + rule.id,
      '<!-- horae ' + JSON.stringify(rule) + ' -->',
      body,
    ]),
  ].join('\n');
}
const frame = {
  role: 'main',
  mode: 'coding',
  tools: ['workspace.edit', 'context.inspect'],
  paths: [],
  question: '',
} as const;
function ref(artifacts: ArtifactStore, origin: AgentMdRef['origin'], content: string): AgentMdRef {
  return { origin, name: origin + '.md', hash: artifacts.put(content).hash };
}
describe('AgentMD original text and routing', () => {
  it('reuses only equivalent selections and keeps shared pages and model projections immutable', () => {
    const { artifacts } = storage();
    const base = ref(
      artifacts,
      'builtin',
      v1(
        [{ id: 'tone', load: 'always' }, 'A'],
        [
          {
            id: 'edit',
            load: 'when',
            paths: ['src/**/*.ts'],
            roles: ['main'],
            tools: ['workspace.edit'],
          },
          'B',
        ],
        [{ id: 'page', load: 'reference', modes: ['coding'] }, 'abcdef'.repeat(1000)],
      ),
    );
    const select = (question: string, path: string) =>
      selectAgentMd([base], artifacts, { ...frame, paths: [path], question });
    const first = select('继续', 'src/one.ts');
    expect(select('另一条消息', 'src/two.ts')).toBe(first);
    expect(first.manifest.loaded.map((c) => c.id)).toEqual(['tone', 'edit']);
    expect(select('', 'docs/readme.md').manifest.loaded.map((c) => c.id)).toEqual(['tone']);
    for (const overrides of [{ role: 'worker' as const }, { tools: [] }])
      expect(
        selectAgentMd([base], artifacts, {
          ...frame,
          ...overrides,
          paths: ['src/one.ts'],
        }).manifest.loaded.map((c) => c.id),
      ).toEqual(['tone']);
    const page = select('@agentmd(builtin#page)', 'src/one.ts');
    expect(select('仔细看 @agentmd(builtin#page:0)', 'src/three.ts')).toBe(page);
    expect(select('@agentmd(builtin#page:7)', 'src/one.ts').manifest.loaded.at(-1)?.startByte).toBe(
      page.manifest.loaded.at(-1)!.startByte + 7,
    );
    const full = agentMdPacket(page);
    expect(agentMdPacket(page)).toBe(full);
    expect('directory' in full).toBe(true);
    expect('directory' in agentMdPacket(page, false)).toBe(false);
    expect(() => {
      page.bodies[0] = 'mutation';
    }).toThrow();
    expect(() => {
      page.manifest.references[0]!.title = 'mutation';
    }).toThrow();
    expect(() => {
      full.layers[0]!.name = 'mutation';
    }).toThrow();
    expect(select('继续', 'src/one.ts').bodies[0]).toBe('A\n');
    const renamed = selectAgentMd([{ ...base, name: 'renamed.md' }], artifacts, frame);
    expect(agentMdPacket(renamed).layers[0]?.name).toBe('renamed.md');
    for (let offset = 1; offset <= 10; offset++)
      select('@agentmd(builtin#page:' + offset + ')', 'src/one.ts');
    const readAgain = select('@agentmd(builtin#page)', 'src/one.ts');
    expect(readAgain).not.toBe(page);
    expect(readAgain).toEqual(page);
    const other = storage();
    expect(() => selectAgentMd([base], other.artifacts, frame)).toThrow();
  });
  it('preserves heading tie order, the reason for selection, and explicit unknown mentions', () => {
    const { artifacts } = storage();
    const text = '# Thread\n' + 'A'.repeat(5000) + '\n# Thread\nB';
    const sources = [ref(artifacts, 'builtin', text), ref(artifacts, 'personal', text)];
    const select = (question: string) => selectAgentMd(sources, artifacts, { ...frame, question });
    const matched = select('Review thread');
    expect(matched.manifest.loaded.map((s) => [s.origin, s.reason])).toEqual([
      ['builtin', 'heading'],
      ['builtin', 'heading'],
    ]);
    expect(select('thread @agentmd(personal#unknown)').bodies).toEqual([]);
    const name = matched.manifest.loaded[0]!.id;
    expect(select('@agentmd(personal#' + name + ')').manifest.loaded[0]).toMatchObject({
      id: name,
      origin: 'personal',
      reason: 'mention',
    });
  });
  it('compiles verified selections identically to detached input and validates caller-supplied data', () => {
    const { artifacts } = storage();
    const selection = selectAgentMd([ref(artifacts, 'personal', '用中文回答。')], artifacts, frame);
    const source: UserContextSource = {
      taskId: 'task',
      turnId: 'turn',
      turnOrdinal: 1,
      mode: 'coding',
      inputVersion: 1,
      contractVersion: 1,
      root: {
        goal: '检查结果',
        hardConstraints: [],
        acceptanceCriteria: [{ id: 'a', text: '核对来源' }],
      },
      messages: [],
    };
    const single = new SingleContextCompiler(),
      ultra = new UltraContextCompiler();
    const raw = structuredClone(selection);
    const previous = single.compile({ ...source, agentMd: raw });
    expect(single.compile(source, selection)).toEqual(previous);
    expect(ultra.commander(source, selection)).toEqual(previous);
    expect(single.compile(source, raw)).toEqual(previous);
    Object.freeze(raw);
    raw.manifest.loaded[0]!.hash = 'invalid';
    expect(() => single.compile(source, raw)).toThrow();
    expect(() => single.compile({ ...source, agentMd: raw })).toThrow();
    expect(() => single.compile({ ...source, agentMd: selection }, selection)).toThrow('twice');
  });
  it('saves the exact previewed bytes or a newer edit and preserves the previous profile on rejection', () => {
    const { store, artifacts } = storage();
    const preview = (content: string) =>
      manageAgentMd(store, artifacts, { action: 'preview', name: 'draft.md', content }).preview!;
    const save = (content: string, expectedRevision: number) =>
      manageAgentMd(store, artifacts, {
        action: 'save',
        origin: 'personal',
        name: 'saved.md',
        content,
        expectedRevision,
      });
    const draft = v1([{ id: 'edit', load: 'when', paths: ['src/**/*.ts'] }, '草稿\r\n']);
    const first = preview(draft);
    first.sections[0]!.paths![0] = 'docs/**';
    const saved = save(draft, 0).personal!;
    expect(saved.hash).toBe(first.hash);
    expect(saved.sections[0]!.paths).toEqual(['src/**/*.ts']);
    preview('替换字符 �');
    expect(() => save('替换字符 \uD800', 1)).toThrow('Unicode');
    expect(manageAgentMd(store, artifacts, { action: 'get' }).revision).toBe(1);
    expect(save('新草稿\n😀', 1).personal?.hash).toBe(parseAgentMd('新草稿\n😀').hash);
    expect(
      manageAgentMd(store, artifacts, { action: 'read', origin: 'personal' }).editor?.content,
    ).toBe('新草稿\n😀');
  });
  it('bounds the serialized model block even when long titles dwarf all mandatory bodies', () => {
    const { artifacts } = storage();
    const title = '载'.repeat(220);
    const source =
      '<!-- horae-agentmd:1 -->\n' +
      Array.from(
        { length: 1200 },
        (_, i) =>
          '## ' +
          title +
          ' ' +
          i +
          '\n<!-- horae ' +
          JSON.stringify({ id: 's' + i, load: 'always' }) +
          ' -->\nx\n',
      ).join('');
    const surface = selectAgentMd(
      [ref(artifacts, 'builtin', source), ref(artifacts, 'personal', 'PERSONAL')],
      artifacts,
      frame,
    );
    expect(Buffer.byteLength(source)).toBeGreaterThan(800000);
    expect(surface.manifest.sources[0]?.bytes).toBe(Buffer.byteLength(source));
    expect(surface.manifest.loaded[0]?.title).toContain(title);
    for (const includeDirectory of [true, false]) {
      const packet = agentMdPacket(surface, includeDirectory);
      expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(AGENT_MD_PACKET_BYTES);
      if (!('sectionFields' in packet)) throw Error('expected compact rows');
      expect(packet.layers[0]!.rows).toEqual(
        Array.from({ length: 1200 }, (_, i) => ['s' + i, 'x\n']),
      );
      expect(packet.layers[1]!.rows[0]?.[1]).toBe('PERSONAL');
    }
  });
  it('measures JSON escaping, shortens only optional pages and preserves the exact next UTF-8 offset', () => {
    const { store, artifacts } = storage();
    const long = ('\u0001'.repeat(40) + '页😀').repeat(800);
    const refText = v1(
      [{ id: 'must', load: 'always' }, 'm'.repeat(7000)],
      [{ id: 'paper', load: 'reference' }, long],
    );
    const source = ref(artifacts, 'personal', refText);
    const surface = selectAgentMd([source], artifacts, {
      ...frame,
      question: '@agentmd(personal#paper)',
    });
    const first = surface.manifest.loaded[1]!;
    expect(first.nextOffsetBytes).toBeGreaterThan(0);
    expect(first.nextOffsetBytes).toBeLessThan(4096);
    expect(surface.bodies[0]).toBe('m'.repeat(7000) + '\n');
    const next = inspectAgentMd(
      artifacts,
      surface.manifest,
      {
        origin: source.origin,
        hash: source.hash,
        sectionId: 'paper',
        offsetBytes: first.nextOffsetBytes!,
        maxBytes: 24,
      },
      0,
      1,
    );
    expect(
      long.startsWith(
        surface.bodies[1]! + ('content' in next.payload ? next.payload.content : 'MISSING'),
      ),
    ).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(agentMdPacket(surface)))).toBeLessThanOrEqual(
      AGENT_MD_PACKET_BYTES,
    );
    expect(() =>
      selectAgentMd(
        [ref(artifacts, 'builtin', v1([{ id: 'must', load: 'always' }, '\u0001'.repeat(8000)]))],
        artifacts,
        frame,
      ),
    ).toThrow('24 KiB');
    expect(() =>
      manageAgentMd(store, artifacts, {
        action: 'save',
        origin: 'builtin',
        name: 'control.md',
        expectedRevision: 0,
        content: v1([{ id: 'must', load: 'always' }, '\u0001'.repeat(8000)]),
      }),
    ).toThrow('24 KiB');
    expect(manageAgentMd(store, artifacts, { action: 'get' }).revision).toBe(0);
  });
  it('drops only the owned instruction field from replay, even inside a history or scoped reasoning envelope', () => {
    const chatText = 'A user example containing {"agentMd":{"layers":[]}}';
    const p = {
      taskId: 'own',
      rootAuthority: { goal: chatText },
      messages: [{ text: chatText }],
      agentMd: { layers: [{ sections: [{ content: 'OLD_RULE' }] }] },
    };
    const plain = JSON.stringify(p);
    const kept = JSON.parse(historicalAgentMdPrompt(plain, 'own'));
    expect(kept).toEqual({ taskId: 'own', rootAuthority: p.rootAuthority, messages: p.messages });
    const envelope = {
      currentPacket: plain,
      retiredHistory: { authority: 'public-history-extract-not-new-evidence', notes: [chatText] },
    };
    const replay = JSON.parse(historicalAgentMdPrompt(JSON.stringify(envelope), 'own'));
    expect(JSON.parse(replay.currentPacket)).toEqual(kept);
    expect(replay.retiredHistory).toEqual(envelope.retiredHistory);
    const scoped =
      'local\nBEGIN_SCOPED_REASONING_PACKET\n' +
      JSON.stringify({ taskId: 'own', readOnly: true, agentMd: p.agentMd, question: chatText }) +
      '\nEND_SCOPED_REASONING_PACKET\n';
    expect(historicalAgentMdPrompt(scoped, 'own')).not.toContain('OLD_RULE');
    expect(historicalAgentMdPrompt(scoped, 'own')).toContain('BEGIN_SCOPED_REASONING_PACKET');
    expect(historicalAgentMdPrompt(plain, 'other')).toBe(plain);
    expect(historicalAgentMdPrompt(chatText, 'own')).toBe(chatText);
  });
  it('indexes exported conversations by source block, keeps every byte and excludes historical turns from standing rules', () => {
    const { artifacts } = storage();
    const source =
      '\n--- [system prompt] ---\nHistorical system text\n# Output\nOriginal\n--- [user turn] ---\n# Output\nHistorical user text\n--- [tool result: Read] ---\nResult';
    const doc = parseAgentMd(source),
      sections = [...doc.sections.values()];
    expect(doc.format).toBe('transcript');
    expect(sections.map((s) => s.title)).toEqual([
      'system prompt',
      'system prompt / Output',
      'user turn',
      'user turn / Output',
      'tool result: Read',
    ]);
    expect(sections.map((s) => doc.bytes.subarray(s.start, s.end).toString()).join('')).toBe(
      source,
    );
    const origin = ref(artifacts, 'personal', source);
    const silent = selectAgentMd([origin], artifacts, { ...frame, question: 'Output' });
    expect(silent.bodies).toEqual([]);
    const explicit = selectAgentMd([origin], artifacts, {
      ...frame,
      question: '@agentmd(personal#' + sections[3]!.rule.id + ')',
    });
    expect(explicit.bodies[0]).toContain('Historical user text');
    expect(agentMdPacket(explicit).layers[0]?.usage).toContain('Historical transcript');
  });
  it('tracks UTF-8 byte ranges through BOM, CRLF, fenced examples and nested headings', () => {
    const body = [
      '先核对 😀',
      '~~~markdown',
      '## fence',
      '<!-- horae {"id":"fake","load":"always"} -->',
      '~~~',
      '### 细节',
      '<!--',
      '## comment',
      '-->',
      '保留结尾。',
    ].join('\r\n');
    const doc = parseAgentMd(
      '\uFEFF' + v1([{ id: 'edit', load: 'always' }, body]).replace(/(?<!\r)\n/g, '\r\n'),
    );
    const section = doc.sections.get('edit')!;
    expect([...doc.sections.keys()]).toEqual(['edit']);
    let output = '',
      offset: number | null = 0;
    do {
      const p = agentMdPage(doc, section, offset, 7);
      output += p.content;
      offset = p.nextOffsetBytes;
    } while (offset !== null);
    expect(output).toBe(body);
    expect(() => agentMdPage(doc, section, 1, 7)).toThrow('UTF-8');
  });
  it('keeps all bytes of ordinary Markdown, including lead-in and repeated headings', () => {
    const content = '\r\n# A\r\n首段\r\n## B\r\n一\r\n## B\r\n二\r\n';
    const doc = parseAgentMd(content),
      sections = [...doc.sections.values()];
    expect(sections).toHaveLength(4);
    expect(new Set(sections.map((s) => s.rule.id)).size).toBe(4);
    expect(sections.map((s) => doc.bytes.subarray(s.start, s.end).toString()).join('')).toBe(
      content,
    );
    expect(sections.every((s) => s.rule.load === 'always')).toBe(true);
  });
  it('rejects incomplete metadata, unknown fields, duplicate IDs, unsupported versions and invalid bytes', () => {
    for (const content of [
      '<!-- horae-agentmd:2 -->\n# V2',
      '<!-- horae-agentmd:1 -->\n## 标题\n未知正文',
      v1([{ id: 'same', load: 'always' }, 'a'], [{ id: 'same', load: 'reference' }, 'b']),
      v1([{ id: 'rule', load: 'when' }, 'a']),
      v1([{ id: 'bad', load: 'always', modes: ['coding'] }, 'a']),
      v1([{ id: 'ref', load: 'reference' }, '   ']),
      '<!-- horae-agentmd:1 -->\n## Hi\n<!-- horae {"id":"hi","load":"always","role":"main"} -->\nHi',
      Buffer.from([0xc3, 0x28]),
      Buffer.alloc(1048577, 65),
      v1([{ id: 'huge', load: 'always' }, 'a'.repeat(16385)]),
    ])
      expect(() => parseAgentMd(content)).toThrow();
  });
  it('loads only applicable sections in source order and reads frozen references by directory or UTF-8 page', () => {
    const { artifacts } = storage();
    const base = ref(
      artifacts,
      'builtin',
      v1(
        [{ id: 'tone', load: 'always' }, 'BASE'],
        [
          {
            id: 'open',
            load: 'when',
            roles: ['worker', 'main'],
            modes: ['coding'],
            tools: ['workspace.edit'],
            paths: ['src/**/*.ts'],
          },
          'PATH',
        ],
        [{ id: 'manual', load: 'reference' }, '材料😀'.repeat(2000)],
        [{ id: 'hidden', load: 'reference', roles: ['context'] }, 'MANAGER_ONLY'],
      ),
    );
    const personal = ref(artifacts, 'personal', v1([{ id: 'tone', load: 'always' }, 'PERSONAL']));
    const surface = selectAgentMd([base, personal], artifacts, {
      ...frame,
      paths: ['src/lib/run.ts'],
      question: '@agentmd(builtin#manual)',
    });
    expect(surface.manifest.loaded.map((c) => [c.origin, c.id, c.reason])).toEqual([
      ['builtin', 'tone', 'always'],
      ['builtin', 'open', 'when'],
      ['builtin', 'manual', 'mention'],
      ['personal', 'tone', 'always'],
    ]);
    const packet = agentMdPacket(surface);
    expect(packet.layers.map((l) => l.origin)).toEqual(['builtin', 'personal']);
    expect(packet.layers[0]!.sections[2]!.nextOffsetBytes).toBeGreaterThan(4000);
    const read = { origin: base.origin, hash: base.hash, offsetBytes: 0, maxBytes: 31 };
    const directory = inspectAgentMd(artifacts, surface.manifest, read, 0, 1);
    expect(directory.payload).toMatchObject({ sections: [{ id: 'manual' }], nextOffset: null });
    const p = inspectAgentMd(artifacts, surface.manifest, { ...read, sectionId: 'manual' }, 0, 1);
    expect(p.payload).toMatchObject({ content: '材料😀材料😀材料😀', nextOffsetBytes: 30 });
    const pageTwo = selectAgentMd([base, personal], artifacts, {
      ...frame,
      question: '@agentmd(builtin#manual:30)',
    });
    expect(pageTwo.manifest.loaded.find((c) => c.id === 'manual')?.startByte).toBe(
      surface.manifest.references[0]!.startByte + 30,
    );
    expect(() =>
      inspectAgentMd(artifacts, surface.manifest, { ...read, sectionId: 'hidden' }, 0, 1),
    ).toThrow('不在本轮');
    expect(() =>
      inspectAgentMd(artifacts, surface.manifest, { ...read, hash: personal.hash }, 0, 1),
    ).toThrow('不在本轮');
    expect(agentMdEditRefreshRequired(artifacts, surface.manifest, ['src/other.ts'])).toBe(false);
    const before = selectAgentMd([base, personal], artifacts, frame);
    expect(agentMdEditRefreshRequired(artifacts, before.manifest, ['src/other.ts'])).toBe(true);
    expect(agentMdEditRefreshRequired(artifacts, before.manifest, ['docs/x.md'])).toBe(false);
    const manager = selectAgentMd([base, personal], artifacts, {
      ...frame,
      role: 'context',
      paths: ['src/run.ts'],
    });
    expect(manager.manifest.references.map((c) => c.id)).toContain('hidden');
    expect(manager.manifest.loaded.map((c) => c.id)).not.toContain('open');
  });
  it('matches headings of long plain files and keeps unread bodies out of the packet', () => {
    const { artifacts } = storage(),
      primary = ref(
        artifacts,
        'builtin',
        '# Tracing\n' + 'First '.repeat(1600) + '\n# Invoicing\nPRIVATE_UNREQUESTED',
      );
    const surface = selectAgentMd([primary], artifacts, {
      ...frame,
      question: 'Tell me about tracing',
    });
    expect(surface.manifest.loaded.map((c) => c.reason)).toEqual(['heading']);
    expect(Buffer.byteLength(surface.bodies[0]!)).toBe(4096);
    expect(JSON.stringify(agentMdPacket(surface))).not.toContain('PRIVATE_UNREQUESTED');
  });
  it('preserves both frozen versions across restart, rejects stale saves and restores each layer independently', () => {
    const db = storage();
    let rev = 0;
    const save = (origin: AgentMdRef['origin'], content: string) =>
      manageAgentMd(db.store, db.artifacts, {
        action: 'save',
        origin,
        name: origin + '.md',
        content,
        expectedRevision: rev++,
      });
    const start = (id: string) => freezeAgentMd(db.store, db.artifacts, 'task', id);
    const textFor = (id: string) =>
      selectAgentMd(runAgentMdSources(db.store, 'task', id), db.artifacts, frame).bodies.map((x) =>
        x.trim(),
      );
    const factory = manageAgentMd(db.store, db.artifacts, { action: 'get' }).builtin;
    save('builtin', '基座 A');
    save('personal', '习惯 A');
    start('one');
    save('builtin', '基座 B');
    save('personal', '习惯 B');
    expect(() =>
      manageAgentMd(db.store, db.artifacts, {
        action: 'save',
        origin: 'personal',
        name: 'x.md',
        content: 'stale',
        expectedRevision: 0,
      }),
    ).toThrow('设置已在别处更新');
    start('two');
    db.reopen();
    start('one');
    expect(textFor('one')).toEqual(['基座 A', '习惯 A']);
    expect(textFor('two')).toEqual(['基座 B', '习惯 B']);
    manageAgentMd(db.store, db.artifacts, {
      action: 'enable',
      expectedRevision: rev++,
      enabled: false,
    });
    expect(save('personal', '习惯 C').enabled).toBe(false);
    start('three');
    expect(textFor('three')).toEqual(['基座 B']);
    const restored = manageAgentMd(db.store, db.artifacts, {
      action: 'restore',
      expectedRevision: rev++,
    });
    expect(restored.builtin.hash).toBe(factory.hash);
    expect(restored.personal?.name).toBe('personal.md');
    manageAgentMd(db.store, db.artifacts, {
      action: 'enable',
      expectedRevision: rev++,
      enabled: true,
    });
    start('four');
    expect(textFor('four').at(-1)).toBe('习惯 C');
    expect(
      manageAgentMd(db.store, db.artifacts, { action: 'remove', expectedRevision: rev++ }).personal,
    ).toBeNull();
  });
  it('rejects oversized combined always rules atomically and identifies overlapping conditional rules', () => {
    const db = storage();
    const raw = v1([{ id: 'long', load: 'always' }, 'q'.repeat(9000)]);
    manageAgentMd(db.store, db.artifacts, {
      action: 'save',
      origin: 'builtin',
      name: 'base',
      content: raw,
      expectedRevision: 0,
    });
    expect(() =>
      manageAgentMd(db.store, db.artifacts, {
        action: 'save',
        origin: 'personal',
        name: 'mine',
        content: raw,
        expectedRevision: 1,
      }),
    ).toThrow('16 KiB');
    expect(manageAgentMd(db.store, db.artifacts, { action: 'get' })).toMatchObject({
      revision: 1,
      personal: null,
    });
    const b = ref(
      db.artifacts,
      'builtin',
      v1(
        [{ id: 'a', load: 'when', modes: ['coding'] }, 'x'.repeat(10000)],
        [{ id: 'b', load: 'when', roles: ['main'] }, 'x'.repeat(8000)],
      ),
    );
    expect(() => selectAgentMd([b], db.artifacts, frame)).toThrow('builtin#a、builtin#b');
  });
  it('selects the context manager field manual for its actual job', () => {
    const files = [
      'AGENTS.md',
      'context-selection.md',
      'retrieval.md',
      'memory.md',
      'compaction.md',
      'custom.md',
    ].map((name) => ({ name, content: name }));
    expect(
      managerJobGuides(files, {
        maintenance: false,
        retrieval: true,
        memory: false,
        compaction: false,
      }).map((f) => f.name),
    ).toEqual(['AGENTS.md', 'context-selection.md', 'retrieval.md', 'custom.md']);
    expect(
      managerJobGuides(files, {
        maintenance: true,
        retrieval: false,
        memory: true,
        compaction: true,
      }).map((f) => f.name),
    ).toEqual(['AGENTS.md', 'memory.md', 'compaction.md', 'custom.md']);
  });
});

describe('scoped preferences and runtime rules', () => {
  it('rejects an oversized combination before saving and counts only applicable modes', () => {
    const db = storage();
    const preference = '写'.repeat(2048);
    const save = (preferences: Record<string, string>) =>
      manageAgentMd(db.store, db.artifacts, {
        action: 'preferences',
        expectedRevision: 0,
        preferences,
      });
    expect(() => save({ reply: preference, work: preference, coding: preference })).toThrow(
      'horae-pref-coding',
    );
    expect(save({ general: preference, research: preference, coding: preference }).revision).toBe(
      1,
    );
  });
  it('holds obsolete local changes for comparison while loading the new factory chapter', () => {
    const db = storage();
    db.store.putRecord('agentmd-profile', 'default', {
      revision: 2,
      enabled: true,
      builtin: null,
      personal: null,
      chapters: [
        { id: 'core', baseHash: 'f'.repeat(64), content: 'OLD_CORE' },
        { id: 'obsolete', baseHash: '0'.repeat(64), content: 'OLD_REMOVED' },
      ],
    });
    const view = manageAgentMd(db.store, db.artifacts, { action: 'simulate', ...frame });
    const core = view.chapters!.find((c) => c.id === 'core')!;
    expect(core).toMatchObject({ state: 'conflict', content: 'OLD_CORE' });
    expect(core.factoryContent).toEqual(
      view.simulation!.loaded.find((c) => c.id === 'core')!.content.trim(),
    );
    expect(view.chapters!.find((c) => c.id === 'obsolete')).toMatchObject({
      state: 'conflict',
      content: 'OLD_REMOVED',
    });
    expect(JSON.stringify(view.simulation)).not.toContain('OLD_');
  });
  it('pins managed preferences and a raw manual independently, also across a restart', () => {
    const db = storage();
    const manage = (command: unknown) => manageAgentMd(db.store, db.artifacts, command);
    const select = (id: string, role: AgentMdRole = 'main', mode: AgentMdMode = 'research') =>
      selectAgentMd(runAgentMdSources(db.store, 'task', id), db.artifacts, {
        ...frame,
        role,
        mode,
      });
    const atLimit = 'z'.repeat(4096);
    manage({
      action: 'save',
      origin: 'personal',
      expectedRevision: 0,
      name: 'notes',
      content: atLimit,
    });
    const view = manage({
      action: 'preferences',
      expectedRevision: 1,
      preferences: {
        reply: 'DEAR_READER',
        work: 'RECORD_RESULTS',
        research: 'MATCH_SPLIT',
        coding: 'CHECK_UI',
      },
    });
    expect(view.personal?.bytes).toBe(4096);
    expect(view.effectivePersonal?.bytes).toBeGreaterThan(4096);
    expect(manage({ action: 'read', origin: 'personal' }).editor?.content).toEqual(atLimit);
    freezeAgentMd(db.store, db.artifacts, 'task', 'v1');
    manage({ action: 'preferences', expectedRevision: 2, preferences: { reply: 'AFTER' } });
    freezeAgentMd(db.store, db.artifacts, 'task', 'v2');
    db.reopen();
    const direct = select('v1').bodies.join('');
    expect(direct).toContain(atLimit);
    expect(direct).toContain('DEAR_READER');
    expect(direct).toContain('MATCH_SPLIT');
    expect(direct).not.toContain('CHECK_UI');
    expect(select('v1', 'context').bodies.join('')).not.toContain('DEAR_READER');
    expect(select('v1', 'context').bodies.join('')).not.toContain('RECORD_RESULTS');
    expect(select('v1', 'worker').bodies.join('')).not.toContain(atLimit);
    expect(select('v1', 'worker').bodies.join('')).toContain('MATCH_SPLIT');
    expect(select('v1', 'reasoning', 'coding').bodies.join('')).toContain('CHECK_UI');
    expect(select('v2').bodies.join('')).toContain('AFTER');
    expect(select('v2').bodies.join('')).not.toContain('DEAR_READER');
    manage({ action: 'enable', expectedRevision: 3, enabled: false });
    expect(
      manage({
        action: 'simulate',
        mode: 'research',
        role: 'main',
        tools: [],
        paths: [],
        question: '',
      }).simulation?.loaded.some((x) => x.origin === 'personal'),
    ).toBe(false);
  });
  it('keeps heading selection and exact offsets when a personal handbook exceeds 4 KiB', () => {
    const db = storage();
    const raw = '# Data dictionary\n' + '精确记录'.repeat(600);
    const manage = (command: unknown) => manageAgentMd(db.store, db.artifacts, command);
    manage({
      action: 'save',
      origin: 'personal',
      expectedRevision: 0,
      name: 'handbook',
      content: raw,
    });
    manage({ action: 'preferences', expectedRevision: 1, preferences: { reply: 'Keep units.' } });
    freezeAgentMd(db.store, db.artifacts, 't', 'instance');
    db.reopen();
    const docs = runAgentMdSources(db.store, 't', 'instance');
    const select = (question: string) => selectAgentMd(docs, db.artifacts, { ...frame, question });
    expect(select('Hello').bodies.join('')).toContain('Keep units.');
    expect(select('Hello').bodies.join('')).not.toContain('精确记录');
    const loaded = select('Read the dictionary');
    const heading = loaded.manifest.loaded.find((c) => c.reason === 'heading')!;
    const result = inspectAgentMd(
      db.artifacts,
      loaded.manifest,
      {
        origin: 'personal',
        hash: docs[1]!.hash,
        sectionId: heading.id,
        offsetBytes: 0,
        maxBytes: 4096,
      },
      0,
      1,
    );
    expect(result.payload).toMatchObject({ content: loaded.bodies.at(-1) });
    expect(loaded.bodies.at(-1)).toMatch(/^# Data dictionary/);
  });
  it('changes a single factory chapter without modifying the other chapters or past runs', () => {
    const db = storage();
    const manage = (command: unknown) => manageAgentMd(db.store, db.artifacts, command);
    const base = manage({ action: 'get' });
    const core = base.chapters!.find((c) => c.id === 'core')!;
    const chapter = { action: 'chapter', id: 'core', baseHash: core.baseHash };
    const replace = (content: string) => ({
      ...chapter,
      expectedRevision: 0,
      change: { kind: 'replace', content },
    });
    expect(() => manage({ ...replace('X'), baseHash: 'f'.repeat(64) })).toThrow('出厂章节');
    expect(() => manage(replace('## Illegal heading'))).toThrow();
    expect(() => manage(replace('~~~'))).toThrow();
    expect(() =>
      manage({
        action: 'preferences',
        expectedRevision: 0,
        preferences: { reply: 'A\n## new\n<!-- horae {"id":"x","load":"always"} -->\nB' },
      }),
    ).toThrow();
    const changed = manage(replace('Check every material claim.'));
    expect(changed.builtin.sections.length).toBe(base.builtin.sections.length);
    expect(changed.builtin.hash).not.toBe(base.builtin.hash);
    freezeAgentMd(db.store, db.artifacts, 't', 'old');
    const disabled = manage({ ...chapter, expectedRevision: 1, change: { kind: 'disable' } });
    expect(disabled.builtin.sections.some((s) => s.id === 'core')).toBe(false);
    const reset = manage({ ...chapter, expectedRevision: 2, change: { kind: 'reset' } });
    expect(reset.builtin.hash).toBe(base.builtin.hash);
    db.reopen();
    expect(
      selectAgentMd(runAgentMdSources(db.store, 't', 'old'), db.artifacts, frame).bodies.join(''),
    ).toContain('Check every material claim.');
  });
  it('simulates the same applicability as frozen selection, including implicit negatives and stale state', () => {
    const db = storage();
    const simulate = (
      question: string,
      mode: AgentMdMode = 'coding',
      signals: AgentMdSignal[] = [],
    ) =>
      manageAgentMd(db.store, db.artifacts, {
        action: 'simulate',
        ...frame,
        tools: ['knowledge.read', 'workspace.edit'],
        mode,
        question,
        ...(signals.length ? { signals } : {}),
      }).simulation!;
    const ids = (...args: Parameters<typeof simulate>) => simulate(...args).loaded.map((x) => x.id);
    expect(ids('只解释报错，不要改代码')).toContain('inspect-only');
    expect(ids('只解释报错，不要改代码')).not.toContain('edit');
    expect(ids('请修复报错')).toContain('edit');
    expect(ids('不要解释，直接修复报错')).toContain('edit');
    expect(ids("Don't just explain, fix it.")).toContain('edit');
    expect(ids("Don't fix it yet.")).not.toContain('edit');
    expect(ids('暂时不要修复，只分析原因')).not.toContain('edit');
    expect(ids('Review this line\n> fix it')).not.toContain('edit');
    expect(ids('只润色摘要', 'research')).not.toContain('check-sources');
    expect(ids('核对摘要中提升 2% 的原文与条件', 'research')).toContain('check-sources');
    expect(ids('Verify the claim', 'research', ['research-conflict'])).toContain(
      'research-conflict',
    );
    expect(ids('Verify the claim', 'research')).not.toContain('research-conflict');
    freezeAgentMd(db.store, db.artifacts, 't', 'prod');
    const select = (signals: AgentMdSignal[]) =>
      selectAgentMd(runAgentMdSources(db.store, 't', 'prod'), db.artifacts, { ...frame, signals });
    expect(select(['check-failed'])).not.toBe(select(['check-scope']));
    expect(select(['check-failed'])).toBe(select(['check-failed']));
    expect(select(['check-failed']).manifest.selector?.signals).toEqual(['check-failed']);
    expect(() =>
      parseAgentMd(
        '<!-- horae-agentmd:1 -->\n## Heading\n<!-- horae {"id":"x","load":"always","signals":["resume"]} -->\ncontent',
      ),
    ).toThrow();
  });
  it('keeps failed checks visible until the same command succeeds on the current revision', () => {
    const edit = { name: 'workspace.edit', status: 'OK', revision: 'r1', nextRevision: 'r2' };
    const pass = { name: 'workspace.run', revision: 'r2', status: 'OK', key: 'tests', exitCode: 0 };
    const fail = { ...pass, exitCode: 1 };
    const lint = { ...pass, key: 'lint' };
    const unavailable = { ...pass, status: 'ENVIRONMENT_UNAVAILABLE', exitCode: null };
    const check = (...observations: GuidanceObservation[]) =>
      observedSignals({ observations, revision: 'r2', tools: ['workspace.run'] });
    expect(check(edit, fail, lint)).toEqual(['check-failed']);
    expect(check(edit, fail, lint, pass)).toEqual(['check-scope']);
    expect(check(edit, fail, { ...lint, exitCode: 1 }, pass)).toEqual(['check-failed']);
    expect(check(edit, pass, fail)).toEqual(['check-failed']);
    expect(check(edit, unavailable, lint)).toEqual(['check-blocked']);
    expect(check(edit, unavailable, pass)).toEqual(['check-scope']);
    expect(check(edit, fail, { ...pass, exitCode: null })).toEqual(['check-failed']);
    expect(check(edit, fail, { ...pass, revision: 'r1' })).toEqual(['check-failed']);
    expect(check(edit, { ...fail, revision: 'r1' }, lint)).toEqual(['check-scope']);
    expect(check(fail, edit, lint)).toEqual(['check-scope']);
    expect(check(edit, { ...fail, key: undefined }, { ...pass, key: undefined })).toEqual([
      'check-failed',
    ]);
    expect(check(edit, fail, { ...pass, key: undefined })).toEqual(['check-failed']);
    expect(check(fail, lint)).toEqual(['check-failed']);
  });
  it('binds notices to actual results, and never treats an unrelated zero exit as verified behavior', () => {
    const edit = receiptObservation('workspace.edit', 'OK', {
      revisionHash: 'r1',
      payload: { kind: 'edit', nextRevisionHash: 'r2' },
    });
    const run = receiptObservation(
      'workspace.run',
      'OK',
      { revisionHash: 'r2', payload: { kind: 'execution', exitCode: 0 } },
      'same',
    );
    const failed = { ...run, exitCode: 1 };
    const state = (...observations: GuidanceObservation[]) =>
      observedSignals({
        observations,
        revision: 'r2',
        tools: ['workspace.run'],
        peerAvailable: true,
      });
    expect(state(edit)).toContain('verify-change');
    expect(state(edit, { ...run, revision: 'r1' })).toContain('verify-change');
    expect(state(edit, failed)).toEqual(['check-failed']);
    expect(state(edit, failed, failed)).toEqual(
      expect.arrayContaining(['repeat-failure', 'peer-check']),
    );
    expect(state(edit, failed, run)).toEqual(['check-scope']);
    expect(state(edit, { ...run, status: 'ENVIRONMENT_UNAVAILABLE' })).toEqual(['check-blocked']);
    expect(
      observedSignals({ observations: [], tools: [], research: { freshness: 'STALE' } }),
    ).toEqual(['research-stale']);
    expect(
      observedSignals({
        observations: [],
        tools: [],
        peerAvailable: true,
        research: {
          freshness: 'CURRENT',
          claimReview: {
            total: 2,
            checked: true,
            conflicts: 1,
            limited: 0,
            unassessed: 1,
            pendingIds: [],
          },
        },
      }),
    ).toEqual(['research-conflict', 'research-unsupported', 'peer-check']);
    expect(
      observedSignals({ observations: [], tools: [], research: { freshness: 'CURRENT' } }),
    ).toEqual([]);
  });
});
