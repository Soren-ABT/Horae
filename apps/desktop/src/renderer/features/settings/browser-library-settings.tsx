import { locale, t } from '../../i18n.js';
import { useState, type ReactNode } from 'react';
import type {
  Bookmark,
  BrowserContact,
  BrowserWorkspaceInput,
  BrowserWorkspaceView,
} from '../../../../../../packages/contracts/src/browser-workspace.js';
import { sideBrowserUrl } from '../../../../../../packages/contracts/src/side-browser.js';
import { Icon } from '../../icons.js';
import { Select, SettingsCard, SettingsRow, SettingsSection, Switch } from '../../ui/index.js';
import { browserProfileLabel, openBrowserLink } from '../../use-browser-workspace.js';
import { BrowserSitePermissions } from './browser-site-permissions.js';

type Props = {
  view: BrowserWorkspaceView;
  act: (input: BrowserWorkspaceInput) => Promise<boolean>;
};
const kinds = {
  history: '浏览历史',
  storage: '网站数据',
  cache: '缓存',
  downloads: '下载记录',
};
const downloadStates: Record<string, string> = {
  progressing: '下载中',
  completed: '已完成',
  interrupted: '已中断',
  cancelled: '已取消',
};
const emptyAccount = { id: '', origin: '', username: '', password: '' };
const emptyContact = { id: '', name: '', address: '', phone: '', email: '' };
const historyChoices = [
  { value: 'ask', label: '询问' },
  { value: 'deny', label: '禁止' },
] as const;
const annotationChoices = [
  { value: 'include', label: '附上选区' },
  { value: 'ask', label: '询问' },
  { value: 'text', label: '仅文字' },
] as const;
const accountFields = [
  { key: 'origin', label: '站点地址', type: 'url' },
  { key: 'username', label: '账号', type: 'text' },
  { key: 'password', label: '密码', type: 'password' },
] as const;
const contactFields = [
  { key: 'name', label: '姓名', inputMode: 'text' },
  { key: 'email', label: '邮箱', inputMode: 'email' },
  { key: 'phone', label: '电话', inputMode: 'tel' },
  { key: 'address', label: '地址', inputMode: 'text' },
] as const;

function BrowserPanel({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <details className="browser-settings-panel">
      <summary>
        <span>{title}</span>
        {count ? <span className="browser-panel-count">{count}</span> : null}
        <Icon name="chevron" size={15} />
      </summary>
      <div className="browser-panel-content">{children}</div>
    </details>
  );
}

export function parseBookmarks(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const items: Bookmark[] = [];
  for (const a of template.content.querySelectorAll('a[href]')) {
    const url = sideBrowserUrl(a.getAttribute('href') ?? '');
    if (!url) continue;
    const parts: string[] = [];
    let list = a.closest('dl');
    while (list) {
      const heading =
        list.previousElementSibling?.closest('h3') ??
        list.parentElement?.querySelector(':scope > h3');
      if (heading) parts.unshift(heading.textContent.trim());
      list = list.parentElement?.closest('dl') ?? null;
    }
    items.push({
      url,
      title: (a.textContent || url).trim().slice(0, 512),
      folder: parts.join('/').slice(0, 512),
    });
    if (items.length >= 5000) break;
  }
  return items;
}

function BrowsingHistory({ view, act }: Props) {
  const [query, setQuery] = useState('');
  const [date, setDate] = useState('');
  const term = query.toLowerCase();
  const hits = view.history.filter(
    (visit) =>
      (visit.url + ' ' + visit.title).toLowerCase().includes(term) &&
      (!date || new Date(visit.at).toLocaleDateString('sv-SE') === date),
  );
  return (
    <>
      <div className="browser-panel-rows">
        <SettingsRow
          label={t('助手查询历史')}
          description={t('由你选择提供哪些记录。')}
          control={
            <Select
              label={t('历史查询授权')}
              options={historyChoices.map((item) => ({ ...item, label: t(item.label) }))}
              value={view.preferences.historyAccess}
              onChange={(historyAccess) =>
                void act({ action: 'preferences', values: { historyAccess } })
              }
            />
          }
        />
      </div>
      {view.history.length > 0 && (
        <div className="browser-controls browser-history-filters">
          <input
            aria-label={t('搜索历史')}
            placeholder={t('标题或站点')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <input
            aria-label={t('访问日期')}
            type="date"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </div>
      )}
      {hits.length ? (
        <ul className="browser-records">
          {hits.map((visit) => (
            <li key={visit.id}>
              <span>
                <button
                  className="browser-record-link"
                  type="button"
                  title={visit.url}
                  onClick={() => void openBrowserLink(visit.url)}
                >
                  {visit.title || visit.url}
                </button>
                <small title={visit.taskId ?? visit.url}>
                  {new URL(visit.url).host} · {new Date(visit.at).toLocaleString(locale())}
                  {visit.taskId ? t(' · 助手') : ''}
                </small>
              </span>
              <button
                type="button"
                className="st-button"
                onClick={() =>
                  void act({
                    action: 'remove',
                    profile: view.profile,
                    kind: 'history',
                    id: visit.id,
                  })
                }
              >
                {t('删除')}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="browser-settings-note">
          {view.history.length ? t('无匹配记录。') : t('暂无历史。')}
        </p>
      )}
    </>
  );
}

function Downloads({ view, act }: Props) {
  const directory = view.preferences.downloadDirectory || t('系统下载文件夹');
  return (
    <>
      <div className="browser-panel-rows">
        <SettingsRow
          label={t('保存位置')}
          description={
            <span className="browser-path" title={directory}>
              {directory}
            </span>
          }
          control={
            <button
              type="button"
              className="st-button"
              onClick={() => void act({ action: 'directory' })}
            >
              {t('更改设置')}
            </button>
          }
        />
        <SettingsRow
          label={t('下载前询问位置')}
          control={
            <Switch
              label={t('下载前询问保存位置')}
              checked={view.preferences.askSave}
              onChange={(askSave) => void act({ action: 'preferences', values: { askSave } })}
            />
          }
        />
      </div>
      {view.downloads.length ? (
        <ul className="browser-records">
          {view.downloads.map((download) => (
            <li key={download.id}>
              <span>
                <span className="browser-record-name" title={download.name}>
                  {download.name}
                </span>
                <small title={download.url}>
                  {downloadStates[download.state]
                    ? t(downloadStates[download.state]!)
                    : download.state}{' '}
                  · {new URL(download.url).host}
                </small>
                {download.state === 'progressing' && (
                  <progress
                    aria-label={t('{name} 下载进度', { name: download.name })}
                    max={download.total > 0 ? download.total : undefined}
                    value={download.total > 0 ? download.received : undefined}
                  />
                )}
              </span>
              <div className="browser-controls">
                <button
                  type="button"
                  className="st-button"
                  onClick={() =>
                    void act({ action: 'locate', profile: view.profile, id: download.id })
                  }
                >
                  {t('定位')}
                </button>
                <button
                  type="button"
                  className="st-button"
                  disabled={download.state === 'progressing'}
                  onClick={() =>
                    void act({
                      action: 'remove',
                      profile: view.profile,
                      kind: 'downloads',
                      id: download.id,
                    })
                  }
                >
                  {t('移除记录')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="browser-settings-note">{t('暂无下载。')}</p>
      )}
    </>
  );
}

function ClearBrowserData({ view, act }: Props) {
  const [selected, select] = useState<(keyof typeof kinds)[]>([]);
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <div className="browser-controls browser-data-choices">
        {(Object.keys(kinds) as (keyof typeof kinds)[]).map((kind) => (
          <label key={kind}>
            <input
              type="checkbox"
              checked={selected.includes(kind)}
              onChange={(event) => {
                setConfirm(false);
                select(
                  event.target.checked
                    ? [...selected, kind]
                    : selected.filter((value) => value !== kind),
                );
              }}
            />
            {t(kinds[kind])}
          </label>
        ))}
      </div>
      {selected.includes('storage') && (
        <p className="browser-settings-note">{t('此身份的网站需重新登录。')}</p>
      )}
      <div className="browser-controls">
        {confirm ? (
          <>
            <button
              type="button"
              className="st-button browser-danger"
              onClick={async () => {
                if (await act({ action: 'clear', profile: view.profile, kinds: selected })) {
                  setConfirm(false);
                  select([]);
                }
              }}
            >
              {t('确认清除')}
            </button>
            <button type="button" onClick={() => setConfirm(false)}>
              {t('取消')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="st-button"
            disabled={!selected.length}
            onClick={() => setConfirm(true)}
          >
            {t('清除所选')}
          </button>
        )}
      </div>
    </>
  );
}

function BookmarkSettings({ view, act }: Props) {
  const [preview, setPreview] = useState<Bookmark[]>([]);
  const [error, setError] = useState('');
  const known = new Set(view.bookmarks.map(({ url }) => url));
  const newBookmarks = new Set(preview.map(({ url }) => url).filter((url) => !known.has(url)));
  const duplicates = preview.length - newBookmarks.size;
  return (
    <>
      <label className="st-button browser-bookmark-import">
        <Icon name="download" size={15} />
        {t('导入 HTML')}
        <input
          aria-label={t('导入 HTML 书签')}
          type="file"
          accept=".html,.htm"
          onChange={async (event) => {
            const input = event.currentTarget;
            const file = input.files?.[0];
            if (!file) return;
            setPreview([]);
            setError('');
            try {
              if (file.size > 4 * 1024 * 1024) throw Error(t('书签文件超过 4 MiB'));
              const items = parseBookmarks(await file.text());
              if (!items.length) throw Error(t('文件中没有可导入的书签'));
              setPreview(items);
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : String(cause));
            }
            input.value = '';
          }}
        />
      </label>
      {error && (
        <p className="browser-settings-error" role="alert">
          {error}
        </p>
      )}
      {preview.length > 0 && (
        <div className="browser-import-preview">
          <p>
            {t('{count} 条', { count: preview.length })}
            {duplicates > 0 ? ' · ' + t('{count} 条重复', { count: duplicates }) : ''}
          </p>
          <ul className="browser-records browser-bookmark-preview">
            {preview.slice(0, 10).map((bookmark, index) => (
              <li key={index}>
                {bookmark.folder ? bookmark.folder + ' / ' : ''}
                {bookmark.title}
              </li>
            ))}
          </ul>
          <div className="browser-controls">
            <button
              type="button"
              className="st-button"
              onClick={async () => {
                if (await act({ action: 'bookmarks', profile: view.profile, items: preview }))
                  setPreview([]);
              }}
            >
              {t('导入书签')}
            </button>
            <button type="button" onClick={() => setPreview([])}>
              {t('取消')}
            </button>
          </div>
        </div>
      )}
      {view.bookmarks.length > 0 && (
        <ul className="browser-records">
          {view.bookmarks.map((bookmark) => (
            <li key={bookmark.url}>
              <button
                type="button"
                className="browser-record-link"
                title={bookmark.url}
                onClick={() => void openBrowserLink(bookmark.url)}
              >
                {bookmark.folder ? bookmark.folder + ' / ' : ''}
                {bookmark.title}
              </button>
              <button
                type="button"
                className="st-button"
                onClick={() =>
                  void act({
                    action: 'remove',
                    profile: view.profile,
                    kind: 'bookmarks',
                    id: bookmark.url,
                  })
                }
              >
                {t('移除')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ExtensionSettings({ view, act }: Props) {
  const [error, setError] = useState('');
  return (
    <>
      {error && (
        <p className="browser-settings-error" role="alert">
          {error}
        </p>
      )}
      <ul className="browser-records">
        {view.extensions.map((item) => (
          <li key={item.id}>
            <span>
              <span className="browser-record-name">{item.name}</span>
              <small>{item.permissions.join('、')}</small>
              {item.error && <small>{item.error}</small>}
            </span>
            <div className="browser-controls">
              <button
                type="button"
                className="st-button"
                onClick={() =>
                  void act({
                    action: 'extension',
                    profile: view.profile,
                    id: item.id,
                    enabled: !item.enabled,
                  })
                }
              >
                {item.enabled ? t('停用') : item.installed ? t('启用') : t('安装')}
              </button>
              {item.enabled && (
                <button
                  type="button"
                  className="st-button"
                  onClick={() => {
                    setError('');
                    void window.horae
                      .browserPage({
                        action: 'extensionOptions',
                        profile: view.profile,
                        id: item.id,
                      })
                      .catch((cause) => setError(String(cause)));
                  }}
                >
                  {t('配置')}
                </button>
              )}
              {item.installed && (
                <button
                  type="button"
                  className="st-button"
                  onClick={() =>
                    void act({
                      action: 'remove',
                      profile: view.profile,
                      kind: 'extensions',
                      id: item.id,
                    })
                  }
                >
                  {t('移除')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function SavedPasswords({ view, act }: Props) {
  const [account, setAccount] = useState(emptyAccount);
  return (
    <>
      <form
        className="browser-account-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            await act({
              action: 'password',
              profile: view.profile,
              ...account,
              id: account.id || crypto.randomUUID(),
            })
          )
            setAccount(emptyAccount);
        }}
      >
        {accountFields.map(({ key, label, type }) => (
          <input
            key={key}
            aria-label={t(label)}
            placeholder={t(label)}
            type={type}
            autoComplete="off"
            required
            value={account[key]}
            onChange={(event) => setAccount({ ...account, [key]: event.target.value })}
          />
        ))}
        <div className="browser-controls">
          <button className="st-button">{t('保存账号')}</button>
          {account.id && (
            <button type="button" onClick={() => setAccount(emptyAccount)}>
              {t('取消')}
            </button>
          )}
        </div>
      </form>
      {view.passwords.length > 0 && (
        <ul className="browser-records">
          {view.passwords.map((entry) => (
            <li key={entry.id}>
              <span>
                <span className="browser-record-name">{entry.username}</span>
                <small>{entry.origin}</small>
              </span>
              <div className="browser-controls">
                <button
                  type="button"
                  className="st-button"
                  onClick={() => setAccount({ ...entry, password: '' })}
                >
                  {t('编辑')}
                </button>
                <button
                  type="button"
                  className="st-button"
                  onClick={() =>
                    void act({
                      action: 'remove',
                      profile: view.profile,
                      kind: 'passwords',
                      id: entry.id,
                    })
                  }
                >
                  {t('删除')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
function SavedContacts({ view, act }: Props) {
  const [contact, setContact] = useState<BrowserContact>(emptyContact);
  return (
    <>
      <form
        className="browser-account-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            await act({
              action: 'contact',
              profile: view.profile,
              contact: { ...contact, id: contact.id || crypto.randomUUID() },
            })
          )
            setContact(emptyContact);
        }}
      >
        {contactFields.map(({ key, label, inputMode }) => (
          <input
            key={key}
            aria-label={t(label)}
            placeholder={t(label)}
            inputMode={inputMode}
            required={key === 'name'}
            value={contact[key]}
            onChange={(event) => setContact({ ...contact, [key]: event.target.value })}
          />
        ))}
        <div className="browser-controls">
          <button className="st-button">{t('保存联系人')}</button>
          {contact.id && (
            <button type="button" onClick={() => setContact(emptyContact)}>
              {t('取消')}
            </button>
          )}
        </div>
      </form>
      {view.contacts.length > 0 && (
        <ul className="browser-records">
          {view.contacts.map((entry) => (
            <li key={entry.id}>
              <span>
                <span className="browser-record-name">{entry.name}</span>
                {(entry.email || entry.phone) && <small>{entry.email || entry.phone}</small>}
              </span>
              <div className="browser-controls">
                <button type="button" className="st-button" onClick={() => setContact(entry)}>
                  {t('编辑')}
                </button>
                <button
                  type="button"
                  className="st-button"
                  onClick={() =>
                    void act({
                      action: 'remove',
                      profile: view.profile,
                      kind: 'contacts',
                      id: entry.id,
                    })
                  }
                >
                  {t('删除')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AdvancedSettings({ view, act }: Props) {
  return (
    <div className="browser-panel-rows">
      <SettingsRow
        label={t('批注截图')}
        control={
          <Select
            label={t('批注截图')}
            options={annotationChoices.map((item) => ({ ...item, label: t(item.label) }))}
            value={view.preferences.annotation}
            onChange={(annotation) => void act({ action: 'preferences', values: { annotation } })}
          />
        }
      />
      <SettingsRow
        label={t('开发者诊断')}
        description={t('仅限获准页面。')}
        control={
          <Switch
            label={t('当前页开发者诊断')}
            checked={view.preferences.developer}
            onChange={(developer) => void act({ action: 'preferences', values: { developer } })}
          />
        }
      />
    </div>
  );
}

export function BrowserLibrarySettings(props: Props) {
  const { view } = props;
  const managedProfile = view.profiles.find(({ id }) => id === view.profile);
  const title =
    view.preferences.profile === 'temporary' && managedProfile
      ? t('管理 · {name}', { name: browserProfileLabel(managedProfile) })
      : t('管理');
  return (
    <SettingsSection title={title}>
      <SettingsCard key={view.profile}>
        <BrowserPanel title={t('网站权限')}>
          <BrowserSitePermissions {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('下载')} count={view.downloads.length}>
          <Downloads {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('浏览历史')} count={view.history.length}>
          <BrowsingHistory {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('书签')} count={view.bookmarks.length}>
          <BookmarkSettings {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('密码')} count={view.passwords.length}>
          <SavedPasswords {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('联系人')} count={view.contacts.length}>
          <SavedContacts {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('内置扩展')}>
          <ExtensionSettings {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('高级')}>
          <AdvancedSettings {...props} />
        </BrowserPanel>
        <BrowserPanel title={t('清除浏览数据')}>
          <ClearBrowserData {...props} />
        </BrowserPanel>
      </SettingsCard>
    </SettingsSection>
  );
}
