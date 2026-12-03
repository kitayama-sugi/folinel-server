import { createAuthClient } from "better-auth/react"
import { getToken } from "./credentials"

export const authClient = createAuthClient({
  basePath: "/api/auth",
  fetchOptions: {
    credentials: "omit",
    timeout: 10_000,
    auth: { type: "Bearer", token: () => getToken() ?? "" },
  },
})
