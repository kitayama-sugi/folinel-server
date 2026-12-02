const messages: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不正确。",
  EMAIL_NOT_VERIFIED: "请先完成邮箱验证。",
  BANNED_USER: "此账号已被停用。",
  INVALID_EMAIL: "请输入有效的邮箱地址。",
  INVALID_ORIGIN: "页面来源未获授权，请检查后台访问地址。",
  MISSING_OR_NULL_ORIGIN: "请求缺少页面来源，请刷新后重试。",
  VALIDATION_ERROR: "请检查邮箱和密码格式。",
  AUTH_REQUEST_FAILED: "认证请求未通过，请检查输入后重试。",
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}

// 原生认证错误和项目前置检查错误有两种结构，只按错误码映射文案。
export function authErrorMessage(
  error: unknown,
  retryAfter: string | null = null
) {
  const outer = record(error)
  const inner = record(outer.error)
  const code = typeof inner.code === "string" ? inner.code : outer.code
  if (code === "RATE_LIMITED" || outer.status === 429) {
    const seconds = Number(retryAfter)
    return Number.isSafeInteger(seconds) && seconds > 0
      ? `请求过于频繁，请在 ${seconds} 秒后重试。`
      : "请求过于频繁，请稍后重试。"
  }
  return typeof code === "string" && Object.hasOwn(messages, code)
    ? messages[code]
    : "暂时无法连接服务，请稍后重试。"
}
