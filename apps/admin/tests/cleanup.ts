import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
export default function cleanup() {
  const directory = process.env.FOLINEL_ADMIN_E2E_DIRECTORY
  if (
    directory &&
    resolve(directory).startsWith(join(tmpdir(), "folinel-admin-browser-"))
  )
    rmSync(directory, { recursive: true, force: true })
}
