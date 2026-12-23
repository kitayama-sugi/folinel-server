const messages: Record<string, string> = {
  UNAUTHORIZED: "登录已失效，请重新登录。",
  FORBIDDEN: "当前账号没有执行此操作的权限。",
  USER_NOT_FOUND: "账号不存在，请刷新列表。",
  USER_ALREADY_BANNED: "账号已停用，请刷新查看当前状态。",
  USER_NOT_BANNED: "账号已恢复，请刷新查看当前状态。",
  INVALID_REQUEST: "请检查填写的内容及日期范围。",
  VECTOR_CONFIG_CONFLICT:
    "其他管理员已更新向量服务，请撤销修改并刷新后重新编辑。",
  VECTOR_KEY_REQUIRED: "新增站点或修改地址时需要重新填写 API Key。",
  VECTOR_UNAVAILABLE: "站点测试失败，请检查地址、密钥、模型和超时设置。",
  VECTOR_NOT_CONFIGURED: "服务端未完成向量服务配置。",
  AI_CONFIG_CONFLICT: "其他管理员已更新生成服务，请撤销修改并刷新后重新编辑。",
  AI_KEY_REQUIRED: "新增站点或修改地址时需要重新填写 API Key。",
  AI_PROVIDER_UNAVAILABLE:
    "未收到完整的流式回答，请检查地址、密钥、模型和首字时限。",
  AI_PROVIDER_MISSING: "站点已删除，请刷新配置。",
  AI_NOT_CONFIGURED: "密钥不可用，请核对服务端配置并重新填写 API Key。",
  ALERT_CONFIG_CONFLICT: "其他管理员已更新告警配置，请刷新后重新编辑。",
  ALERT_SECRET_REQUIRED: "新增告警渠道或修改敏感地址时必须填写对应 Webhook 或密钥。",
  ALERT_CHANNEL_MISSING: "该告警渠道不存在，请刷新配置。",
  ALERT_NOT_CONFIGURED: "告警加密密钥不可用，请核对服务端认证密钥配置。",
  ALERT_DELIVERY_FAILED: "测试告警发送失败，请检查渠道地址、密钥或网络。",
  BACKUP_CONFIG_CONFLICT: "其他管理员已更新备份配置，请刷新后重新编辑。",
  BACKUP_SECRET_REQUIRED: "首次配置、更换 Endpoint 或开启加密时必须填写对应密钥或口令。",
  BACKUP_NOT_CONFIGURED: "请先保存完整的对象存储配置后再执行测试或备份。",
  BACKUP_KEY_UNAVAILABLE: "备份加密密钥不可用，请核对服务端认证密钥配置。",
  BACKUP_CONNECTION_FAILED: "对象存储连接测试失败，请检查 Endpoint、Bucket 与访问密钥。",
  BACKUP_ALREADY_RUNNING: "当前已有备份任务在排队或执行中，请稍候。",
  SITE_SETTINGS_CONFLICT:
    "其他管理员已发布新配置。请先复制要保留的修改，再刷新页面核对。",
  INVALID_EMAIL_DOMAIN: "请输入域名，不要包含网址、邮箱或通配符。",
  EMAIL_DOMAIN_ALREADY_BLOCKED: "该域名已在限制列表中。",
  EMAIL_DOMAIN_NOT_FOUND: "该域名规则已不存在，请刷新列表。",
  REDEMPTION_CODE_NOT_FOUND: "兑换码不存在，请刷新列表。",
  REDEMPTION_CODE_ALREADY_DISABLED: "该兑换码已停用。",
  REDEMPTION_CODE_ALREADY_REDEEMED: "该兑换码已兑换，不能停用。",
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
  const detailCodes = new Set([
    "ALERT_DELIVERY_FAILED",
    "ALERT_SECRET_REQUIRED",
    "BACKUP_CONNECTION_FAILED",
    "BACKUP_SECRET_REQUIRED",
  ])
  if (
    typeof code === "string" &&
    detailCodes.has(code) &&
    typeof inner.message === "string" &&
    inner.message.trim()
  ) {
    return inner.message.trim()
  }
  return typeof code === "string" && Object.hasOwn(messages, code)
    ? messages[code]
    : outer.status === 403
      ? "当前账号没有执行此操作的权限。"
      : outer.status === 409
        ? "数据状态已变化，请刷新列表后重试。"
        : outer.status === 422
          ? "请检查填写的内容及日期范围。"
          : "暂时无法连接服务，请稍后重试。"
}
