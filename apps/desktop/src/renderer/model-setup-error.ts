/** Keep transport bodies and structured validation payloads out of the setup UI. */
export function modelSetupError(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  if (/CONFIG_CHANGED|CREDENTIAL_UNAVAILABLE/.test(text))
    return '连接已变化，请重新选择并确认密钥。';
  if (/NAVIGATION_VERSION_CONFLICT/.test(text)) return '配置已更新，请返回列表重新打开。';
  if (/PROFILE_MISMATCH|BUDGET_UNIT_MISMATCH|INVALID|ZodError/.test(text))
    return '配置无效，请检查模型与运行选项。';
  return '保存未完成，配置已保留，请重试。';
}
