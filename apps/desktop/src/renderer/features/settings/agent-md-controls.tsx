import { locale, t } from '../../i18n.js';
import { useState } from 'react';
import {
  AGENT_MD_SIGNALS,
  type AgentMdCommand,
  type AgentMdSettings,
  type AgentMdPreferences,
  type AgentMdSignal,
} from '../../../../../../packages/contracts/src/agent-md.js';
import { instructionTitle } from './agent-md-titles.js';
import { SettingsSection } from '../../ui/index.js';

type Command = (cmd: AgentMdCommand, applied?: (result: AgentMdSettings) => void) => Promise<void>;
type Props = {
  view: AgentMdSettings;
  request: Command;
  disabled: boolean;
  onEditing: (active: boolean) => void;
  onSaved: () => void;
};
const preferences = {
  reply: ['回复风格', '用于直接向你交付的主助手和指挥者。', '例如，默认用中文回答，先说结论。'],
  work: [
    '工作习惯',
    '用于主助手、指挥者、执行者和推理席。',
    '例如，遇到阻碍时，先完成不受影响的部分。',
  ],
  general: ['通用', '在 Horae 通用模式中使用。', '例如，代写消息时只给可直接发送的正文。'],
  coding: ['编程', '在 Hephaestus 编程模式中使用。', '例如，优先复现现象，并说明实际检查范围。'],
  research: ['科研', '在 Metis 科研模式中使用。', '例如，比较实验时保留指标定义和样本划分。'],
} as const;
type Field = keyof AgentMdPreferences;
type Chapter = NonNullable<AgentMdSettings['chapters']>[number];
const stateLabels = {
  factory: '出厂',
  custom: '已修改',
  disabled: '已停用',
  conflict: '出厂版本已更新，旧修改暂停使用',
};
const modes = {
  general: 'Horae · 通用',
  coding: 'Hephaestus · 编程',
  research: 'Metis · 科研',
} as const;
const roles = {
  main: '主助手',
  commander: '指挥者',
  worker: '工作包执行者',
  reasoning: '推理席',
  context: '上下文管理',
} as const;

export function AgentMdControls({ view, request, disabled, onEditing, onSaved }: Props) {
  const [selection, select] = useState<Field>('reply');
  const [draft, setDraft] = useState<AgentMdPreferences | null>(null);
  const [chapter, setChapter] = useState<Chapter | null>(null);
  const options = draft ?? view.preferences ?? {};
  const dirty = draft !== null || chapter !== null;
  const close = () => {
    setChapter(null);
    setDraft(null);
    onEditing(false);
  };
  const done = () => {
    close();
    onSaved();
  };
  function change(change: Extract<AgentMdCommand, { action: 'chapter' }>['change']) {
    if (!chapter) return;
    void request(
      {
        action: 'chapter',
        id: chapter.id,
        baseHash: chapter.baseHash,
        expectedRevision: view.revision,
        change,
      },
      done,
    );
  }
  return (
    <>
      <SettingsSection title={t('个人偏好')}>
        <fieldset className="agent-md-card agent-md-editor" disabled={disabled || !!chapter}>
          <div className="agent-md-tabs" role="group" aria-label={t('偏好范围')}>
            {(Object.keys(preferences) as Field[]).map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={k === selection}
                onClick={() => select(k)}
              >
                {t(preferences[k][0])}
                {options[k]?.trim() && <i aria-label={t('已填写')} />}
              </button>
            ))}
          </div>
          <label>
            <span>{t(preferences[selection][1])}</span>
            <textarea
              aria-label={t(preferences[selection][0])}
              rows={3}
              maxLength={2048}
              value={options[selection] ?? ''}
              placeholder={t(preferences[selection][2])}
              onChange={(e) => {
                setDraft({ ...options, [selection]: e.target.value });
                onEditing(true);
              }}
            />
          </label>
          <div className="agent-md-actions">
            <button
              disabled={!draft}
              onClick={() =>
                void request(
                  { action: 'preferences', preferences: options, expectedRevision: view.revision },
                  done,
                )
              }
            >
              {t('保存偏好')}
            </button>
            {draft && <button onClick={close}>{t('取消修改')}</button>}
            {!view.enabled && <small>{t('个人层已停用，保存后仍需启用。')}</small>}
            <small className="agent-md-count">{options[selection]?.length ?? 0} / 2,048</small>
          </div>
        </fieldset>
      </SettingsSection>
      {view.chapters && (
        <SettingsSection title={t('默认规则')}>
          <fieldset className="agent-md-editor agent-md-card" disabled={disabled || !!draft}>
            <details
              className="agent-md-rules"
              open={!!chapter || view.chapters.some((c) => c.state === 'conflict') || undefined}
            >
              <summary>
                {t('按章节调整 · {count} 项自定义', {
                  count: view.chapters.filter((c) => c.state !== 'factory').length,
                })}
              </summary>
              <p>
                {t('单独修改或停用一节，其余规则仍随版本更新。工具授权和输出协议由运行时管理。')}
              </p>
              {chapter ? (
                <ChapterEditor
                  chapter={chapter}
                  setChapter={setChapter}
                  change={change}
                  close={close}
                />
              ) : (
                <div className="agent-md-rule-list">
                  {view.chapters.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => {
                        setChapter(c);
                        onEditing(true);
                      }}
                    >
                      <span>{instructionTitle(c.title)}</span>
                      <small>{t(stateLabels[c.state])}</small>
                    </button>
                  ))}
                </div>
              )}
            </details>
          </fieldset>
        </SettingsSection>
      )}
      <SettingsSection title={t('生效预览')}>
        <Simulation request={request} disabled={disabled || dirty} revision={view.revision} />
      </SettingsSection>
    </>
  );
}

function ChapterEditor({
  chapter,
  setChapter,
  change,
  close,
}: {
  chapter: Chapter;
  setChapter: (chapter: Chapter) => void;
  change: (change: Extract<AgentMdCommand, { action: 'chapter' }>['change']) => void;
  close: () => void;
}) {
  const removed = chapter.state === 'conflict' && chapter.factoryContent === undefined;
  return (
    <div className="agent-md-editor">
      <strong>
        {instructionTitle(chapter.title)} · {t(stateLabels[chapter.state])}
      </strong>
      <code>{chapter.id}</code>
      {removed ? (
        <p>{t('新版已移除此可编辑章节。可以复制旧正文，或清除这项自定义。')}</p>
      ) : (
        chapter.state === 'conflict' && (
          <div className="agent-md-result">
            <p>
              {t('目前使用以下出厂正文。')}
              {chapter.previouslyDisabled
                ? t('上一版已停用本节，可再次停用。')
                : t('请对照下方保留的旧修改，再决定是否应用。')}
            </p>
            <pre>{chapter.factoryContent}</pre>
          </div>
        )
      )}
      <textarea
        aria-label={t('章节正文')}
        readOnly={removed}
        value={chapter.content}
        rows={6}
        onChange={(e) => setChapter({ ...chapter, content: e.target.value })}
      />
      <div className="agent-md-actions">
        <button
          disabled={removed || !chapter.content.trim()}
          onClick={() => change({ kind: 'replace', content: chapter.content })}
        >
          {t('应用本节')}
        </button>
        {!removed && chapter.state !== 'disabled' && (
          <button onClick={() => change({ kind: 'disable' })}>{t('停用本节')}</button>
        )}
        {chapter.state !== 'factory' && (
          <button onClick={() => change({ kind: 'reset' })}>
            {removed ? t('清除自定义') : t('恢复本节')}
          </button>
        )}
        <button onClick={close}>{t('返回')}</button>
      </div>
    </div>
  );
}

const split = (s: string) => s.split(/[，,\s]+/).filter(Boolean);
function Simulation({
  request,
  disabled,
  revision,
}: {
  request: Command;
  disabled: boolean;
  revision: number;
}) {
  const [mode, setMode] = useState<keyof typeof modes>('general');
  const [role, setRole] = useState<keyof typeof roles>('main');
  const [tools, setTools] = useState(''),
    [paths, setPaths] = useState(''),
    [question, setQuestion] = useState('');
  const [signal, setSignal] = useState<AgentMdSignal | ''>('');
  const [result, setResult] = useState<AgentMdSettings | null>(null);
  const simulation = result?.revision === revision ? result.simulation : undefined;
  return (
    <fieldset
      className="agent-md-card agent-md-editor"
      disabled={disabled}
      onChange={() => setResult(null)}
    >
      <details className="agent-md-rules">
        <summary>{t('模拟当前设置下的模型请求')}</summary>
        <p>
          {t(
            '根据已保存的两层指令选章。仅本地预览，无模型调用。项目约定和工具权限以真实任务为准。',
          )}
        </p>
        <div className="agent-md-grid">
          <label>
            {t('工作模式')}
            <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              {Object.entries(modes).map(([id, title]) => (
                <option value={id} key={id}>
                  {t(title)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('执行角色')}
            <select value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
              {Object.entries(roles).map(([id, title]) => (
                <option value={id} key={id}>
                  {t(title)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('可用工具')}
            <input
              value={tools}
              onChange={(e) => setTools(e.target.value)}
              placeholder="workspace.edit, workspace.run"
            />
          </label>
          <label>
            {t('工作路径')}
            <input
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
              placeholder="src/main.ts"
            />
          </label>
          <label>
            {t('模拟状态')}
            <select value={signal} onChange={(e) => setSignal(e.target.value as typeof signal)}>
              <option value="">{t('仅根据输入匹配')}</option>
              {Object.entries(AGENT_MD_SIGNALS).map(([id, title]) => (
                <option value={id} key={id}>
                  {t(title)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('用户输入')}
            <input
              value={question}
              maxLength={8192}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={t('例如，只解释这个错误')}
            />
          </label>
        </div>
        <button
          onClick={() => {
            setResult(null);
            void request(
              {
                action: 'simulate',
                role,
                mode,
                tools: split(tools),
                paths: paths
                  .split(/[，,]/)
                  .map((p) => p.trim())
                  .filter(Boolean),
                question,
                ...(signal ? { signals: [signal] } : {}),
              },
              setResult,
            );
          }}
        >
          {t('查看生效指令')}
        </button>
        {simulation && (
          <section className="agent-md-result" aria-label={t('模拟结果')}>
            <strong>
              {t('载入 {loaded} 节 · 可回读 {available} 节', {
                loaded: simulation.loaded.length,
                available: simulation.referenceCount,
              })}
            </strong>
            <small>
              {t('正文 {body} / 16,384 B · 请求数据块 {packet} / 24,576 B', {
                body: simulation.bodyBytes.toLocaleString(locale()),
                packet: simulation.packetBytes.toLocaleString(locale()),
              })}
            </small>
            {!!simulation.signals.length && (
              <span>{simulation.signals.map((s) => t(AGENT_MD_SIGNALS[s])).join(' · ')}</span>
            )}
            {!!simulation.duplicates.length && (
              <span>
                {t('同名章节均已加载，个人层补充默认层。')}{' '}
                {simulation.duplicates.join(locale() === 'zh-CN' ? '、' : ', ')}
              </span>
            )}
            {simulation.loaded.map((s) => (
              <details key={s.origin + s.id}>
                <summary>
                  {s.origin === 'builtin' ? t('默认') : t('个人')} ·{' '}
                  {s.origin === 'builtin' ? instructionTitle(s.title) : s.title} <code>{s.id}</code>
                </summary>
                <pre>{s.content}</pre>
              </details>
            ))}
          </section>
        )}
      </details>
    </fieldset>
  );
}
