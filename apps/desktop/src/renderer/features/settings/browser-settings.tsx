import { t } from '../../i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../icons.js';
import {
  Select,
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  Switch,
} from '../../ui/index.js';
import { browserProfileLabel, useBrowserWorkspace } from '../../use-browser-workspace.js';
import { BrowserLibrarySettings } from './browser-library-settings.js';
import type {
  BrowserPreferences,
  BrowserWorkspaceView,
} from '../../../../../../packages/contracts/src/browser-workspace.js';
import './browser-settings.css';

const destinations = [
  { value: 'builtin', label: 'Horae 内置浏览器' },
  { value: 'system', label: '系统浏览器' },
] as const;

function WorkIdentity({
  view,
  act,
}: Pick<ReturnType<typeof useBrowserWorkspace>, 'act'> & {
  view: BrowserWorkspaceView;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const add = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const form = useId();

  useEffect(() => {
    if (adding) field.current?.focus();
  }, [adding]);

  const close = () => {
    setAdding(false);
    setName('');
    add.current?.focus();
  };

  return (
    <>
      <SettingsRow
        label={t('工作身份')}
        description={
          view.preferences.profile === 'temporary' ? t('关闭最后一个标签后清除。') : undefined
        }
        control={
          <div className="browser-controls browser-identity-actions">
            <Select
              label={t('工作身份')}
              value={view.preferences.profile}
              options={[
                ...view.profiles.map((profile) => ({
                  value: profile.id,
                  label: browserProfileLabel(profile),
                })),
                { value: 'temporary', label: t('临时身份') },
              ]}
              onChange={(profile) => void act({ action: 'preferences', values: { profile } })}
            />
            <button
              ref={add}
              type="button"
              className="st-button browser-icon-action"
              aria-label={t('新建工作身份')}
              title={t('新建工作身份')}
              aria-expanded={adding}
              aria-controls={adding ? form : undefined}
              onClick={() => (adding ? close() : setAdding(true))}
            >
              <Icon name="plus" size={16} />
            </button>
          </div>
        }
      />
      {adding && (
        <form
          className="browser-controls browser-identity-form"
          id={form}
          onSubmit={async (event) => {
            event.preventDefault();
            if (await act({ action: 'profile', name })) close();
          }}
        >
          <input
            ref={field}
            aria-label={t('新身份名称')}
            maxLength={80}
            placeholder={t('身份名称')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <button className="st-button" disabled={!name.trim()}>
            {t('新建')}
          </button>
          <button type="button" onClick={close}>
            {t('取消')}
          </button>
        </form>
      )}
    </>
  );
}

export function BrowserSettings() {
  const { view, error, act } = useBrowserWorkspace();
  const patch = (values: Partial<BrowserPreferences>) =>
    void act({ action: 'preferences', values });
  return (
    <div className="browser-settings">
      <SettingsPage title={t('浏览器')}>
        {error && (
          <p className="browser-settings-error" role="alert">
            {error}
          </p>
        )}
        {view ? (
          <>
            <SettingsSection title={t('打开方式')}>
              <SettingsCard>
                <SettingsRow
                  label={t('网页链接')}
                  control={
                    <Select
                      label={t('网页链接打开位置')}
                      value={view.preferences.webLinks}
                      options={destinations.map((item) => ({ ...item, label: t(item.label) }))}
                      onChange={(webLinks) => patch({ webLinks })}
                    />
                  }
                />
                <SettingsRow
                  label={t('本地开发地址')}
                  control={
                    <Select
                      label={t('本地开发地址打开位置')}
                      value={view.preferences.localLinks}
                      options={destinations.map((item) => ({ ...item, label: t(item.label) }))}
                      onChange={(localLinks) => patch({ localLinks })}
                    />
                  }
                />
                <SettingsRow
                  label={t('显示完整网址')}
                  control={
                    <Switch
                      label={t('显示完整网址')}
                      checked={view.preferences.fullAddress}
                      onChange={(fullAddress) => patch({ fullAddress })}
                    />
                  }
                />
              </SettingsCard>
            </SettingsSection>
            <SettingsSection title={t('控制与身份')}>
              <SettingsCard>
                <SettingsRow
                  label={t('助手控制内置浏览器')}
                  description={t('登录与验证由你接管。')}
                  control={
                    <Switch
                      label={t('允许助手控制内置浏览器')}
                      checked={view.preferences.control}
                      onChange={(control) => patch({ control })}
                    />
                  }
                />
                <WorkIdentity view={view} act={act} />
              </SettingsCard>
            </SettingsSection>
            <BrowserLibrarySettings view={view} act={act} />
          </>
        ) : (
          !error && (
            <p className="browser-settings-note" role="status">
              {t('读取设置…')}
            </p>
          )
        )}
      </SettingsPage>
    </div>
  );
}
