# ui/ 契约

设计系统层。只允许「被引用」，不允许引用业务。

## 允许

- 依赖 React、`icons.js`（纯 SVG 组件）与本节内的 CSS。
- 被 `features/*` 与 `app/*` 引用。

## 禁止

- `import` 任何 `features/*` 或 `app/*`（反向依赖）。
- 读写业务状态（快照、任务、导航）；原语只接受 props。
- 在此层做 IPC / localStorage / 网络请求。外观持久化属于 `features/settings`，不属于本层。

## 不变量

1. 所有颜色、字号、圆角走 `var(--*)`，禁止硬编码色值。
2. 交互元素必须有可见焦点环（`:focus-visible`，2px `--accent-ring`）。
3. 所有控件在禁用态使用 `opacity: .38` 且 `cursor: not-allowed`，不改变尺寸。
4. 原语不渲染文案（除单位后缀），文案由调用方提供。
5. 新增原语必须同时给出 props 类型、无障碍角色与一个使用示例。
