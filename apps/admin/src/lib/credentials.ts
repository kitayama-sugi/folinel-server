const SESSION_KEY = "folinel.admin.session.v1"
const DEVICE_PREFIX = "folinel.admin.device.v1:"
let memoryToken: string | null = null
const listeners = new Set<() => void>()

export function getToken() {
  try {
    return sessionStorage.getItem(SESSION_KEY) ?? memoryToken
  } catch {
    return memoryToken
  }
}
export function setToken(token: string | null) {
  memoryToken = token
  try {
    if (token) sessionStorage.setItem(SESSION_KEY, token)
    else sessionStorage.removeItem(SESSION_KEY)
  } catch {
    /* 禁止存储时保留内存会话，刷新需要重新登录。 */
  }
  listeners.forEach((notify) => notify())
}
export function subscribeToken(notify: () => void) {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}
function deviceKey(email: string) {
  return DEVICE_PREFIX + email.trim().toLowerCase()
}
export function getDeviceToken(email: string) {
  try {
    return localStorage.getItem(deviceKey(email))
  } catch {
    return null
  }
}
export function saveDeviceToken(email: string, token: string) {
  try {
    localStorage.setItem(deviceKey(email), token)
  } catch {
    /* 浏览器禁用存储时不能跨刷新复用设备。 */
  }
}
