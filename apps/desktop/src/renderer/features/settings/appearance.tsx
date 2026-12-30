import './appearance-preview.css';
import { t } from '../../i18n.js';
import { useSyncExternalStore } from 'react';
import {
  MOTION_OPTIONS,
  UI_SCALES,
  getAppearance,
  isAppearanceStorageAvailable,
  resetAppearance,
  setAppearance,
  subscribeAppearance,
  type AppearanceStyle,
  type Appearance,
  type ColorMode,
  type ContentFont,
  type InterfaceFont,
  type MotionPreference,
} from './appearance-store.js';
import {
  NumberField,
  Segmented,
  Select,
  SettingsCard,
  SettingsPage,
  SettingsRow,
} from '../../ui/index.js';
import { Icon } from '../../icons.js';
import { prefersDarkColors, subscribeSystemColors } from './color-mode.js';

const scaleOptions = UI_SCALES.map((scale) => ({
  value: String(scale),
  label: `${Math.round(scale * 100)}%`,
}));

const motionLabels: Record<MotionPreference, string> = {
  system: '跟随系统',
  reduced: '减少',
  full: '保持',
};

const motionOptions = MOTION_OPTIONS.map((value) => ({ value, label: motionLabels[value] }));
const styleOptions: { value: AppearanceStyle; label: string }[] = [
  { value: 'daylight', label: '清透' },
  { value: 'paper', label: '暖纸' },
  { value: 'prism', label: '棱镜 Prism' },
];
const modeOptions: { value: ColorMode; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];
type PrismPalette = Appearance['prismDark'] | Appearance['prismLight'];
const prismOptions: { value: PrismPalette; label: string }[] = [
  { value: 'crystal', label: '白昼冷晶' },
  { value: 'alabaster', label: '暖白画册' },
  { value: 'obsidian', label: '深空黑曜' },
  { value: 'charcoal', label: '暖炭玄岩' },
];
const fontOptions: { value: InterfaceFont; label: string }[] = [
  { value: 'theme', label: '跟随风格' },
  { value: 'source-han', label: '思源黑体' },
  { value: 'claude', label: 'Claude 风格' },
];
const contentFontOptions: { value: ContentFont; label: string }[] = [
  { value: 'interface', label: '沿用界面设置' },
  ...fontOptions,
];
const sizeFields = [
  { key: 'interfaceSize', id: 'interface-font-size', label: '界面字号', min: 12, max: 18 },
  { key: 'contentSize', id: 'content-font-size', label: '内容字号', min: 13, max: 22 },
  { key: 'codeSize', id: 'code-font-size', label: '代码字号', min: 11, max: 20 },
] as const;

function PreviewWindow({ split = false }: { split?: boolean }) {
  return (
    <span className={split ? 'st-preview-window st-preview-dark-half' : 'st-preview-window'}>
      <span className="st-preview-nav" />
      <span className="st-preview-editor" />
    </span>
  );
}

function PreviewOptions<T extends string>({
  label,
  name,
  value,
  options,
  onChange,
}: {
  label: string;
  name: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="st-preview-group" role="radiogroup" aria-labelledby={name + '-label'}>
      <h2 id={name + '-label'}>{label}</h2>
      <div className="st-preview-options">
        {options.map((option) => (
          <label className="st-style-option st-preview-option" key={option.value}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span className="st-appearance-preview" data-preview={option.value} aria-hidden="true">
              <PreviewWindow />
              {option.value === 'system' && <PreviewWindow split />}
            </span>
            <span className="st-preview-caption">
              {t(option.label)}
              <Icon name="check" size={13} />
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function PrismPaletteOptions({ appearance }: { appearance: Appearance }) {
  const systemDark = useSyncExternalStore(subscribeSystemColors, prefersDarkColors, () => false);
  const dark = appearance.colorMode === 'dark' || (appearance.colorMode === 'system' && systemDark);
  return (
    <PreviewOptions
      label={t('棱镜配色')}
      name="prism-palette"
      value={dark ? appearance.prismDark : appearance.prismLight}
      options={prismOptions}
      onChange={(palette) => {
        const light = palette === 'crystal' || palette === 'alabaster';
        const scheme = light ? 'light' : 'dark';
        const systemScheme = systemDark ? 'dark' : 'light';
        const follow = appearance.colorMode === 'system' && scheme === systemScheme;
        setAppearance({
          ...(light ? { prismLight: palette } : { prismDark: palette }),
          colorMode: follow ? 'system' : scheme,
        });
      }}
    />
  );
}

export function AppearanceSettings() {
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
  const stored = isAppearanceStorageAvailable();
  return (
    <SettingsPage title={t('外观')} className="st-preferences st-appearance">
      <PreviewOptions
        label={t('界面风格')}
        name="appearance-style"
        value={appearance.style}
        options={styleOptions}
        onChange={(style) => setAppearance({ style })}
      />
      {appearance.style === 'prism' && <PrismPaletteOptions appearance={appearance} />}
      <PreviewOptions
        label={t('颜色模式')}
        name="appearance-color-mode"
        value={appearance.colorMode}
        options={modeOptions}
        onChange={(colorMode) => setAppearance({ colorMode })}
      />
      <SettingsCard>
        <SettingsRow
          label={t('界面字体')}
          htmlFor="interface-font"
          control={
            <Select
              id="interface-font"
              label={t('界面字体')}
              value={appearance.font}
              options={fontOptions.map((option) => ({ ...option, label: t(option.label) }))}
              onChange={(font) => setAppearance({ font })}
            />
          }
        />
        <SettingsRow
          label={t('界面缩放')}
          control={
            <Segmented
              label={t('界面缩放')}
              value={String(appearance.uiScale)}
              options={scaleOptions}
              onChange={(next) => setAppearance({ uiScale: Number(next) })}
            />
          }
        />
        <SettingsRow
          label={t('新聊天输入框')}
          description={t('对话开始后，输入框会固定在底部。')}
          control={
            <Segmented<Appearance['welcomeLayout']>
              label={t('新聊天输入框')}
              value={appearance.welcomeLayout}
              options={[
                { value: 'docked', label: t('底部'), icon: 'composer-docked' },
                { value: 'centered', label: t('居中'), icon: 'composer-centered' },
              ]}
              onChange={(welcomeLayout) => setAppearance({ welcomeLayout })}
            />
          }
        />
        <SettingsRow
          label={t('动态效果')}
          control={
            <Segmented
              label={t('动态效果')}
              value={appearance.motion}
              options={motionOptions.map((option) => ({ ...option, label: t(option.label) }))}
              onChange={(next) => setAppearance({ motion: next })}
            />
          }
        />
      </SettingsCard>
      <details className="st-appearance-advanced">
        <summary>
          {t('高级')}
          <Icon name="chevron-down" size={16} />
        </summary>
        <SettingsCard>
          <SettingsRow
            label={t('内容字体')}
            htmlFor="content-font"
            control={
              <Select
                id="content-font"
                label={t('内容字体')}
                value={appearance.contentFont}
                options={contentFontOptions.map((option) => ({
                  ...option,
                  label: t(option.label),
                }))}
                onChange={(contentFont) => setAppearance({ contentFont })}
              />
            }
          />
          {sizeFields.map(({ key, id, label, min, max }) => (
            <SettingsRow
              key={key}
              label={t(label)}
              htmlFor={id}
              control={
                <NumberField
                  id={id}
                  label={t(label)}
                  value={appearance[key] ?? (appearance.style === 'paper' ? 16 : 15)}
                  min={min}
                  max={max}
                  unit="px"
                  onChange={(next) => setAppearance({ [key]: next })}
                />
              }
            />
          ))}
        </SettingsCard>
      </details>
      {stored ? null : (
        <p className="st-section-desc" role="status">
          {t('无法写入本机存储，本次改动只在本会话内生效。')}
        </p>
      )}
      <div className="st-actions st-preference-footer">
        <span>{t('保存在此设备')}</span>
        <button type="button" className="st-button" onClick={() => resetAppearance()}>
          {t('恢复默认外观')}
        </button>
      </div>
    </SettingsPage>
  );
}
