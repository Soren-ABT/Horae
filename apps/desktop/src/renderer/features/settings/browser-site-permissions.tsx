import { useEffect, useRef, useState } from 'react';
import {
  PermissionNames,
  type BrowserWorkspaceInput,
  type BrowserWorkspaceView,
  type SiteRule,
} from '../../../../../../packages/contracts/src/browser-workspace.js';
import { Select, SettingsRow, Switch } from '../../ui/index.js';

const permissionLabels = {
  browse: '浏览',
  download: '下载',
  upload: '上传',
  tools: '网站工具',
  camera: '摄像头',
  microphone: '麦克风',
};
const decisions = [
  { value: 'ask', label: '询问' },
  { value: 'block', label: '阻止' },
] as const;
const permissions = PermissionNames.map((value) => ({ value, label: permissionLabels[value] }));
type Props = {
  view: BrowserWorkspaceView;
  act: (input: BrowserWorkspaceInput) => Promise<boolean>;
};

function SiteExceptions({ view, act }: Props) {
  const [adding, setAdding] = useState(false);
  const [rule, setRule] = useState<SiteRule>({
    pattern: '',
    permission: 'browse',
    decision: 'ask',
  });
  const formField = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const exceptions = view.rules.filter(({ pattern }) => pattern !== '*');

  useEffect(() => {
    if (adding) formField.current?.focus();
  }, [adding]);

  const close = () => {
    setAdding(false);
    setRule({ pattern: '', permission: 'browse', decision: 'ask' });
    addButton.current?.focus();
  };

  return (
    <div className="browser-site-exceptions">
      <div className="browser-panel-heading">
        <h3>站点例外</h3>
        <button
          ref={addButton}
          className="st-button"
          type="button"
          aria-expanded={adding}
          onClick={() => (adding ? close() : setAdding(true))}
        >
          {adding ? '收起' : '添加站点'}
        </button>
      </div>
      {adding && (
        <form
          className="browser-rule-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (await act({ action: 'rule', profile: view.profile, rule })) close();
          }}
        >
          <input
            ref={formField}
            aria-label="网站或子域模式"
            placeholder="https://example.org"
            value={rule.pattern}
            onChange={(event) => setRule({ ...rule, pattern: event.target.value })}
            required
          />
          <Select
            label="权限项目"
            options={permissions}
            value={rule.permission}
            onChange={(permission) => setRule({ ...rule, permission })}
          />
          <Select
            label="站点策略"
            options={decisions}
            value={rule.decision}
            onChange={(decision) => setRule({ ...rule, decision })}
          />
          <div className="browser-controls">
            <button className="st-button">保存规则</button>
            <button type="button" onClick={close}>
              取消
            </button>
          </div>
        </form>
      )}
      {exceptions.length > 0 && (
        <ul className="browser-records">
          {exceptions.map((exception) => (
            <li key={exception.pattern + exception.permission}>
              <span>
                <span className="browser-record-name">{exception.pattern}</span>
                <small>
                  {permissionLabels[exception.permission]} ·{' '}
                  {exception.decision === 'ask' ? '询问' : '阻止'}
                </small>
              </span>
              <button
                className="st-button"
                type="button"
                onClick={() =>
                  void act({ action: 'rule', profile: view.profile, rule: exception, remove: true })
                }
              >
                重置
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function BrowserSitePermissions(props: Props) {
  const { view, act } = props;
  return (
    <>
      <h3>默认权限</h3>
      <div className="browser-default-permissions">
        {permissions.map(({ value: permission, label }) => (
          <div key={permission}>
            <span>{label}</span>
            <Select
              label={'默认' + label + '权限'}
              options={decisions}
              value={
                view.rules.find((rule) => rule.pattern === '*' && rule.permission === permission)
                  ?.decision ?? 'ask'
              }
              onChange={(decision) =>
                void act({
                  action: 'rule',
                  profile: view.profile,
                  rule: { pattern: '*', permission, decision },
                })
              }
            />
          </div>
        ))}
      </div>
      <div className="browser-panel-rows">
        <SettingsRow
          label="发现网站工具"
          description="调用时询问。"
          control={
            <Switch
              label="发现网站工具"
              checked={view.preferences.siteTools}
              onChange={(siteTools) => void act({ action: 'preferences', values: { siteTools } })}
            />
          }
        />
      </div>
      <SiteExceptions {...props} />
    </>
  );
}
