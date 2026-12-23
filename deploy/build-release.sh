#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd -P)
target=${1:?请传入尚不存在的发布目录}
[[ ! -e $target && ! -L $target ]] || { echo '发布目录已存在，拒绝覆盖。' >&2; exit 1; }
cd "$repo"
bun install --frozen-lockfile
bun run build
(cd apps/crdt_sync && dart pub get --enforce-lockfile && dart build cli)
crdt_arch=${CRDT_TARGET_ARCH:-}
if [[ -z $crdt_arch ]]; then
  case $(uname -m) in
    x86_64|amd64) crdt_arch=linux_x64 ;;
    aarch64|arm64) crdt_arch=linux_arm64 ;;
    *) echo "不支持的目标架构：$(uname -m)" >&2; exit 1 ;;
  esac
fi
mkdir -p -- "$target/apps/crdt_sync" "$target/apps/admin"
# 真实环境文件、业务文件、测试源码、压测产物和本机依赖不进入发布包。
tar --exclude='node_modules' --exclude='data' --exclude='.env' --exclude='.env.*' \
  --exclude='dist' --exclude='apps/api/tests' --exclude='apps/api/vitest.config.ts' \
  -cf - apps/api package.json bun.lock | tar -xf - -C "$target"
# config 子命令需要无凭据的公开模板；不要放宽上面的环境文件过滤规则。
install -m 0644 apps/api/.env.example "$target/apps/api/.env.example"
cp -a apps/admin/dist "$target/apps/admin/"
cp apps/admin/package.json "$target/apps/admin/"
cp -a "apps/crdt_sync/build/cli/${crdt_arch}/bundle" "$target/apps/crdt_sync/"
tar --exclude='__pycache__' --exclude='*.pyc' --exclude='deploy/tests' --exclude='deploy/loadtest' \
  -cf - deploy | tar -xf - -C "$target"
install -m 0755 "$(command -v bun)" "$target/bun"
printf 'folinel-release-v1\n' > "$target/.folinel-managed-release"
(cd "$target" && ./bun install --frozen-lockfile --production --filter @folinel/api)
printf '已构建发布目录：%s\n' "$target"
