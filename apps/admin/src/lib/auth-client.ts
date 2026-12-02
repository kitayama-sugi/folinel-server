import { createAuthClient } from "better-auth/react"

export const authClient = createAuthClient({
  basePath: "/api/auth",
  fetchOptions: { credentials: "include", timeout: 10_000 },
  sessionOptions: { refetchOnWindowFocus: true, refetchInterval: 60 },
})
