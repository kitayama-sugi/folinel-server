import { getToken, setToken } from "./credentials"
import { authErrorMessage } from "./auth-errors"

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export async function api<T>(
  path: string,
  options: {
    method?: string
    body?: unknown
    signal?: AbortSignal
    timeoutMs?: number
  } = {}
): Promise<T> {
  const token = getToken()
  let response: Response
  try {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000)
    response = await fetch(`/api/v1/admin${path}`, {
      method: options.method ?? "GET",
      credentials: "omit",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${token ?? ""}`,
        ...(options.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
    })
  } catch {
    throw new ApiError(
      0,
      options.method && options.method !== "GET"
        ? "连接中断，操作结果尚未确认。请刷新列表核对后再操作。"
        : "无法连接服务，请检查网络后重试。"
    )
  }
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    if (response.status === 401 && getToken() === token) setToken(null)
    if (response.status === 403 && path !== "/me" && getToken() === token)
      window.dispatchEvent(new Event("folinel:permission-changed"))
    throw new ApiError(
      response.status,
      authErrorMessage(
        { ...body, status: response.status },
        response.headers.get("Retry-After")
      )
    )
  }
  if (!body || typeof body !== "object" || !("data" in body))
    throw new ApiError(
      0,
      options.method && options.method !== "GET"
        ? "响应异常，操作结果尚未确认。请刷新列表核对后再操作。"
        : "服务返回格式异常，请稍后重试。"
    )
  return body.data as T
}
export function queryString(
  fields: Record<string, string | number | undefined>
) {
  const query = new URLSearchParams()
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== undefined && value !== "") query.set(key, String(value))
  })
  return query.size ? `?${query}` : ""
}
export function formFilters(form: HTMLFormElement) {
  return Object.fromEntries(
    [...new FormData(form)]
      .map(([key, value]) => [key, String(value).trim()])
      .filter(([, value]) => value !== "")
      .map(([key, value]) => [
        key,
        key === "createdFrom" || key === "createdTo"
          ? new Date(value).toISOString()
          : value,
      ])
  )
}
export function dateTime(value: string | null) {
  return value
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "—"
}
