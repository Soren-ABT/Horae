import { locale, t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import {
  AGENT_MD_MAX_BYTES,
  type AgentMdCommand,
  type AgentMdSettings,
  type AgentMdSummary,
} from '../../../../../../packages/contracts/src/agent-md.js';
import { SettingsPage, SettingsSection } from '../../ui/index.js';
import './agent-md-settings.css';
import { AgentMdControls } from './agent-md-controls.js';

const example = () =>
  [
    '<!-- horae-agentmd:1 -->',
    '# 我的 Agent 指令',
    '',
    '## 回复习惯',
    '<!-- horae {"id":"reply","load":"when","roles":["main","commander"]} -->',
    '默认用中文回答，并保留代码标识符。',
    '',
    '## 修改代码',
    '<!-- horae {"id":"edit","load":"when","modes":["coding"],"tools":["workspace.edit"]} -->',
    '改完后运行与修改相关的检查。',
    '',
    '## 复盘模板',
    '<!-- horae {"id":"review","load":"reference"} -->',
    '按观察、解释、待验证事项记录。',
    '',
  ]
    .map((line) => t(line))
    .join('\n');
type Origin = 'builtin' | 'personal';
type Draft = { origin: Origin; name: string; content: string; revision: number };

function SectionList({ summary }: { summary: AgentMdSummary }) {
  const [filter, setFilter] = useState(''),
    [limit, setLimit] = useState(16);
  const matching = summary.sections.filter((s) =>
    (s.title + ' ' + s.id).toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <details className="agent-md-index">
      <summary>
        {t('{count} 节', { count: summary.sections.length })} · {(summary.bytes / 1024).toFixed(1)}{' '}
        KiB ·{' '}
        {
          {
            'horae-v1': 'Horae v1',
            markdown: t('普通 Markdown'),
            transcript: t('会话导出 · 参考材料'),
          }[summary.format]
        }
      </summary>
      <input
        aria-label={t('筛选章节')}
        placeholder={t('按标题或 ID 筛选')}
        value={filter}
        onChange={(e) => {
          setFilter(e.target.value);
          setLimit(16);
        }}
      />
      <ul>
        {matching.slice(0, limit).map((s) => (
          <li key={s.id}>
            <strong>{s.title}</strong> <code>{s.id}</code>
            <small>
              {{ always: t('每轮加载'), when: t('条件加载'), reference: t('按需回读') }[s.load]} ·{' '}
              {s.bytes} B
              {s.roles && t(' · 角色 ') + s.roles.join(locale() === 'zh-CN' ? '、' : ', ')}
              {s.modes && t(' · 模式 ') + s.modes.join(locale() === 'zh-CN' ? '、' : ', ')}
              {s.tools && t(' · 工具 ') + s.tools.join(locale() === 'zh-CN' ? '、' : ', ')}
              {s.paths && t(' · 路径 ') + s.paths.join(locale() === 'zh-CN' ? '、' : ', ')}
              {s.signals && t(' · 状态 ') + s.signals.join(locale() === 'zh-CN' ? '、' : ', ')}
            </small>
          </li>
        ))}
      </ul>
      {matching.length > limit && (
        <button type="button" onClick={() => setLimit(limit + 32)}>
          {t('显示更多章节')}
        </button>
      )}
      <small>
        SHA-256 <code>{summary.hash}</code>
      </small>
    </details>
  );
}

function useAgentMdSettings() {
  const [view, setView] = useState<AgentMdSettings | null>(null),
    [draft, setDraft] = useState<Draft | null>(null);
  const [warning, setWarning] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  const [preview, setPreview] = useState<AgentMdSummary | null>(null);
  useEffect(() => {
    let live = true;
    void window.horae
      .agentMd({ action: 'get' })
      .then((v) => {
        if (live) setView(v);
      })
      .catch((e) => {
        if (live) setMessage(String(e));
      });
    return () => {
      live = false;
    };
  }, []);
  async function request(command: AgentMdCommand, applied?: (v: AgentMdSettings) => void) {
    setBusy(true);
    setMessage('');
    try {
      const result = await window.horae.agentMd(command);
      setView(result);
      applied?.(result);
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }
  function edit(origin: Origin) {
    void request({ action: 'read', origin }, (v) => {
      setDraft({
        origin,
        revision: v.revision,
        name: v.editor?.name ?? t('个人 AGENTS.md'),
        content: v.editor?.content ?? '',
      });
      setPreview(null);
      setWarning(false);
    });
  }
  async function importFile(file: File, target: Draft) {
    setBusy(true);
    setMessage('');
    try {
      if (file.size > AGENT_MD_MAX_BYTES) throw new Error(t('文件超过 1 MiB'));
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await file.arrayBuffer(),
      );
      const next = { ...target, name: file.name, content };
      setDraft(next);
      setPreview(null);
      await request({ action: 'preview', name: next.name, content }, (v) =>
        setPreview(v.preview ?? null),
      );
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }
  const close = () => {
    setDraft(null);
    setPreview(null);
    setWarning(false);
  };
  return {
    view,
    draft,
    warning,
    busy,
    message,
    preview,
    setWarning,
    edit,
    request,
    close,
    importFile,
    setDraft,
    setPreview,
    setMessage,
  };
}

function AgentMdEditor({
  settings,
  draft,
}: {
  settings: ReturnType<typeof useAgentMdSettings>;
  draft: Draft;
}) {
  const { busy, preview, view, setDraft, setPreview, importFile, request, close, setMessage } =
    settings;
  const origin = draft.origin,
    base = origin === 'builtin';
  return (
    <fieldset disabled={busy} className="agent-md-editor">
      <label>
        {t('名称')}
        <input
          maxLength={128}
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
      </label>
      <label>
        {t('导入 Markdown 文件')}
        <input
          type="file"
          accept=".md,.markdown,text/markdown,text/plain"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void importFile(file, draft);
          }}
        />
      </label>
      <label>
        {t('指令正文')}
        <textarea
          spellCheck={false}
          rows={15}
          value={draft.content}
          onChange={(e) => {
            setDraft({ ...draft, content: e.target.value });
            setPreview(null);
          }}
        />
      </label>
      {preview && <SectionList summary={preview} />}
      {base && (
        <small>
          {t(
            '保存整份手册会取代章节自定义，之后出厂更新需手动合并。需要跟随更新时，请使用按章节调整。',
          )}
        </small>
      )}
      {!base && (
        <small>
          {t(
            '普通短文用于主助手和指挥者。超过 4 KiB 后按参考手册索引，长期生效的规则可单独写入个人偏好。移除手册会保留快捷偏好。',
          )}
        </small>
      )}
      <div className="agent-md-actions">
        <button
          disabled={!draft.content.trim() || !draft.name.trim()}
          onClick={() =>
            void request(
              {
                action: 'save',
                origin,
                name: draft.name,
                content: draft.content,
                expectedRevision: draft.revision,
              },
              () => {
                close();
                setMessage(t('已保存，下次新运行生效。'));
              },
            )
          }
        >
          {t('保存指令')}
        </button>
        <button
          disabled={!draft.content.trim()}
          onClick={() =>
            void request({ action: 'preview', name: draft.name, content: draft.content }, (v) =>
              setPreview(v.preview ?? null),
            )
          }
        >
          {t('预览解析')}
        </button>
        <button onClick={close}>{t('取消编辑')}</button>
        {base && view?.builtinModified && (
          <button
            onClick={() =>
              void request({ action: 'restore', expectedRevision: draft.revision }, close)
            }
          >
            {t('恢复出厂默认指令')}
          </button>
        )}
        {!base && view?.personal && (
          <button
            onClick={() =>
              void request({ action: 'remove', expectedRevision: draft.revision }, close)
            }
          >
            {t('移除个人指令')}
          </button>
        )}
      </div>
    </fieldset>
  );
}

export function AgentMdSettingsPage() {
  const settings = useAgentMdSettings();
  const [editing, setEditing] = useState(false);
  const { view, draft, warning, busy, message, setWarning, edit, request } = settings;
  return (
    <SettingsPage title={t('Agent 指令')}>
      <p>{t('每次运行先使用默认指令，再应用已启用的个人指令。保存的修改从下一次新运行生效。')}</p>
      {message && <p role="status">{message}</p>}
      {view && (
        <AgentMdControls
          view={view}
          request={request}
          disabled={busy || !!draft || warning}
          onEditing={setEditing}
          onSaved={() => settings.setMessage(t('已保存，下次新运行生效。'))}
        />
      )}
      {view &&
        (['builtin', 'personal'] as const).map((origin) => {
          const base = origin === 'builtin',
            data = base ? view.builtin : view.personal;
          return (
            <SettingsSection key={origin} title={base ? t('完整默认手册') : t('个人手册')}>
              <div className="agent-md-card">
                <strong>{data?.name ?? t('尚未导入个人手册')}</strong>
                {!base && view.effectivePersonal && (
                  <small>
                    {t('快捷偏好与手册共 {count} 节', {
                      count: view.effectivePersonal.sections.length,
                    })}{' '}
                    · {view.enabled ? t('已启用') : t('已停用')}
                  </small>
                )}
                {data && <SectionList summary={data} />}
                <div className="agent-md-actions">
                  <button
                    disabled={busy || !!draft || warning || editing}
                    onClick={() => (base ? setWarning(true) : edit(origin))}
                  >
                    {base ? t('编辑默认指令') : data ? t('编辑个人指令') : t('添加个人指令')}
                  </button>
                  {!base && (data || view.effectivePersonal) && (
                    <button
                      disabled={busy || !!draft || editing}
                      onClick={() =>
                        void request({
                          action: 'enable',
                          expectedRevision: view.revision,
                          enabled: !view.enabled,
                        })
                      }
                    >
                      {view.enabled ? t('停用个人指令') : t('启用个人指令')}
                    </button>
                  )}
                </div>
                {base && warning && (
                  <div role="alert">
                    <p>
                      {t(
                        '默认指令包含 Horae 的通用工作约定。通常只需编辑个人层。修改默认层会影响之后所有新运行，可以随时恢复出厂版本。',
                      )}
                    </p>
                    <button disabled={busy} onClick={() => edit('builtin')}>
                      {t('继续编辑默认指令')}
                    </button>{' '}
                    <button onClick={() => setWarning(false)}>{t('取消')}</button>
                  </div>
                )}
                {draft?.origin === origin && <AgentMdEditor settings={settings} draft={draft} />}
              </div>
            </SettingsSection>
          );
        })}
      <details>
        <summary>{t('Markdown 格式与示例')}</summary>
        <p>
          {t(
            '二级标题定义规则，三级及以下属于正文。always 每轮加载，when 可按 roles、modes、tools、paths、signals 匹配，reference 可在聊天中用 @agentmd(personal#review) 指定。条件类别之间同时满足，同类多个值满足其一即可。',
          )}
        </p>
        <pre>{example()}</pre>
      </details>
    </SettingsPage>
  );
}
