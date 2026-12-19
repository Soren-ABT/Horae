# Security · 安全反馈

## 如何报告

请先检查最新的 `main` 是否仍存在问题。如仓库的 [Security 页面](https://github.com/Soren-ABT/Horae/security)提供 **Report a vulnerability**，请使用私密报告。若该入口不可用，可在 [Issues](https://github.com/Soren-ABT/Horae/issues) 中只请求一条私下联系渠道，省略漏洞详情、目标和复现步骤。

私下报告请提供受影响的提交、系统、入口、最低所需权限、预期和实际行为，以及用虚构数据构造的最小复现。不要上传真实密钥、Cookie、完整日志、数据库、备份、用户资料目录、Playwright 轨迹或私人文档。若凭据已公开，请先到相应服务撤销或更换。

## 本地数据和外部服务

- 桌面运行数据默认位于 Electron 用户数据目录的 `runtime` 子目录。CLI 默认使用 `.horae/default`。会话、附件、工具回执、历史版本和备份都可能含有敏感信息。
- 配置模型、MCP、浏览器、消息网关或远程执行服务时，先核对接收方和授权范围。服务可能接收任务文字、工具结果和所选资料，也可能产生费用。
- 使用隔离项目验证陌生代码和插件。检查文件路径、命令、运行环境和变更内容，再做审批。关闭窗口后仍可能有后台任务运行，退出前检查其状态。
- 工作区版本和备份可帮助恢复本地文件。已经发送的消息、远程写入和外部服务收费需要分别核实。

## Reporting in English

If available, use **Report a vulnerability** on the repository’s [Security page](https://github.com/Soren-ABT/Horae/security). Otherwise, open a public issue requesting a private contact channel only. Keep the details private until a channel is established.

In private, include the commit, operating system, entry point, minimum permissions, impact and a minimal reproduction with fabricated data. Omit secrets, raw traces, databases, credentials and private documents. Revoke any exposed credentials at their source.

The desktop runtime stores data under the Electron profile. The CLI defaults to `.horae/default`. Protect both locations and their backups. Configured providers and integrations can receive prompts, excerpts and tool output. Check the destination, cost and permissions before granting access. Closing a window may leave background work running. Restoring a local backup cannot undo external actions.
