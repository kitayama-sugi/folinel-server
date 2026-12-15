#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
target=${1:?请传入尚不存在的发布目录}
[[ ! -e $target && ! -L $target ]] || { echo '发布目录已存在，拒绝覆盖。' >&2; exit 1; }
cd "$repo"
bun install --frozen-lockfile
bun run build
(cd apps/crdt_sync && dart pub get --enforce-lockfile && dart build cli)
mkdir -p -- "$target/apps/crdt_sync" "$target/apps/admin"
# 配置、业务文件和本机依赖从不进入发布包。
tar --exclude='node_modules' --exclude='data' --exclude='.env' --exclude='.env.*' --exclude='dist' \
  -cf - apps/api package.json bun.lock | tar -xf - -C "$target"
cp -a apps/admin/dist "$target/apps/admin/"
cp apps/admin/package.json "$target/apps/admin/"
cp -a apps/crdt_sync/build/cli/linux_x64/bundle "$target/apps/crdt_sync/"
tar --exclude='__pycache__' -cf - deploy | tar -xf - -C "$target"
install -m 0755 "$(command -v bun)" "$target/bun"
printf 'folinel-release-v1\n' > "$target/.folinel-managed-release"
(cd "$target" && ./bun install --frozen-lockfile --production --filter @folinel/api)
printf '已构建发布目录：%s\n' "$target"
