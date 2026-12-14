const SESSION_KEY = "folinel.admin.session.v1"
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
