import { authErrorMessage } from "@/lib/auth-errors"

export type AdminProfile = {
  id: string
  email: string
  name: string
  emailVerified: true
  role: "admin"
}

export type AdminResult =
  | { status: "ready"; profile: AdminProfile }
  | { status: "signed-out" }
  | { status: "forbidden" }
  | { status: "error"; message: string }

export async function loadAdminProfile(
  signal: AbortSignal
): Promise<AdminResult> {
  const response = await fetch("/api/admin/v1/me", {
    credentials: "include",
    cache: "no-store",
    signal,
  })
  if (response.status === 401) return { status: "signed-out" }
  if (response.status === 403) return { status: "forbidden" }
  if (!response.ok) {
    return {
      status: "error",
      message: authErrorMessage(
        { status: response.status },
        response.headers.get("Retry-After")
      ),
    }
  }
  const body: unknown = await response.json()
  const data =
    body && typeof body === "object" && "data" in body ? body.data : null
  if (
    !data ||
    typeof data !== "object" ||
    !("id" in data) ||
    typeof data.id !== "string" ||
    !("email" in data) ||
    typeof data.email !== "string" ||
    !("name" in data) ||
    typeof data.name !== "string" ||
    !("emailVerified" in data) ||
    data.emailVerified !== true ||
    !("role" in data) ||
    data.role !== "admin"
  ) {
    return { status: "error", message: "账号信息暂时不可用，请重试。" }
  }
  return {
    status: "ready",
    profile: {
      id: data.id,
      email: data.email,
      name: data.name,
      emailVerified: true,
      role: "admin",
    },
  }
}
