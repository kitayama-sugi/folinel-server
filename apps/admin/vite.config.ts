import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv } from "vite"

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "")
  const target = env.ADMIN_API_TARGET || "http://127.0.0.1:8787"
  return {
    plugins: [react(), tailwindcss()],
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      proxy: {
        "/api": {
          target,
          changeOrigin: true,
          configure(proxy) {
            proxy.on("proxyReq", (proxyReq, req) => {
              // 仅将本机 Vite 同源请求映射为 API 来源，保留外部来源供认证拒绝。
              if (req.headers.origin === `http://${req.headers.host}`)
                proxyReq.setHeader("origin", new URL(target).origin)
            })
          },
        },
      },
    },
    resolve: { alias: { "@": resolve(import.meta.dirname, "./src") } },
  }
})
