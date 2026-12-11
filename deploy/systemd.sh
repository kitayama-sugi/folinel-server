#!/usr/bin/env bash
set -euo pipefail
umask 022

fail() { printf '%s\n' "$*" >&2; exit 1; }
case ${1:-} in config|new|existing) mode=$1 ;; *) fail '用法：bash deploy/systemd.sh config|new|existing' ;; esac
[[ $EUID == 0 ]] || fail '请在服务器上以 root 执行。'
repo=$(cd "$(dirname "$0")/.." && pwd -P)
config=/etc/folinel/api.env
base=/opt/folinel
data=/var/lib/folinel
database=$data/folinel.sqlite

# 独立账号运行 API，配置文件由 root 管理。
getent group folinel >/dev/null || groupadd --system folinel
id -u folinel >/dev/null 2>&1 || useradd --system --gid folinel --home-dir "$data" --no-create-home --shell /usr/sbin/nologin folinel
if [[ $mode == config ]]; then
  install -d -m 0750 -o root -g folinel /etc/folinel
  if [[ -e $config || -L $config ]]; then
    [[ -f $config && ! -L $config ]] || fail 'api.env 必须是普通文件。'
    chown root:folinel "$config"
    chmod 0640 "$config"
    echo '已保留 /etc/folinel/api.env。'
  else
    tmp=$(mktemp /etc/folinel/.api.env.XXXXXX)
    trap 'rm -f -- "$tmp"' EXIT
    if [[ -f $repo/apps/api/.env ]]; then
      cp -- "$repo/apps/api/.env" "$tmp"
      echo '已沿用当前项目的 API 配置。'
    else
      secret=$(openssl rand -hex 32)
      while IFS= read -r line; do
        case $line in
          SQLITE_DATABASE_PATH=*) printf 'SQLITE_DATABASE_PATH=%s\n' "$database" ;;
          BETTER_AUTH_SECRET=*) printf 'BETTER_AUTH_SECRET=%s\n' "$secret" ;;
          *) printf '%s\n' "$line" ;;
        esac
      done < "$repo/apps/api/.env.example" > "$tmp"
    fi
    chown root:folinel "$tmp"
    chmod 0640 "$tmp"
    ln -- "$tmp" "$config"
  fi
  echo '请核对 /etc/folinel/api.env 中的公网域名、SMTP 和数据库路径。'
  exit 0
fi

[[ -f $config ]] || fail '请先运行 bash deploy/systemd.sh config。'
bun=$(command -v bun || true)
[[ -x $bun ]] || fail '请在当前账号下安装项目指定的 Bun 并加入 PATH。'
# 正文写入依赖 node:zlib 的 Zstd；在创建发布目录或停服前验证当前运行时。
"$bun" -e 'import { zstdCompressSync, zstdDecompressSync } from "node:zlib"; const data=Buffer.from("Folinel"); if (!zstdDecompressSync(zstdCompressSync(data)).equals(data)) process.exit(1)' || fail '当前 Bun 不支持所需的 Zstd，请安装 README 指定的版本。'
revision=$(git -C "$repo" rev-parse HEAD)
release=$base/releases/$revision
install -d -m 0755 "$base" "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9 || fail '另一次部署正在运行。'
# 只发布当前提交中的源码。隔离的发布目录让安装依赖阶段不影响正在运行的进程。
if [[ ! -d $release ]]; then
  stage=$(mktemp -d "$base/releases/.prepare.XXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  git -C "$repo" archive "$revision" apps/api apps/admin/package.json package.json bun.lock | tar -x -C "$stage"
  install -m 0755 "$bun" "$stage/bun"
  printf 'folinel-release-v1\n' > "$stage/.folinel-managed-release"
  chmod 0755 "$stage"
  (cd "$stage" && ./bun install --frozen-lockfile --production --filter @folinel/api)
  # 使用同一提交和锁文件构建后台；运行目录只接收 dist，不保留 Vite 的开发依赖。
  admin_build=$stage/.admin-build
  mkdir "$admin_build"
  git -C "$repo" archive "$revision" apps/admin apps/api/package.json package.json bun.lock | tar -x -C "$admin_build"
  (cd "$admin_build" && NODE_ENV=development "$bun" install --frozen-lockfile --filter @folinel/admin)
  (cd "$admin_build/apps/admin" && NODE_ENV=production "$bun" --bun run build)
  [[ -s $admin_build/apps/admin/dist/index.html ]] || fail '管理后台构建未生成入口，未发布。'
  mv -T -- "$admin_build/apps/admin/dist" "$stage/apps/admin/dist"
  rm -rf -- "$admin_build"
  mv -T -- "$stage" "$release"
  trap - EXIT
elif [[ ! -s $release/apps/admin/dist/index.html ]]; then
  fail '发布目录缺少管理后台入口，未切换服务。'
fi
cd "$release/apps/api"
run_api() { runuser -u folinel -- env -i HOME="$data" PATH=/usr/bin:/bin NODE_ENV=production "$release/bun" --env-file="$config" "$@"; }
run_api -e 'const e=process.env; if (e.SQLITE_DATABASE_PATH!=="/var/lib/folinel/folinel.sqlite") process.exit(1)' || fail '请检查配置文件权限及 SQLITE_DATABASE_PATH，应指向 /var/lib/folinel/folinel.sqlite。'
run_api -e 'const e=process.env; if (!e.BETTER_AUTH_SECRET || e.BETTER_AUTH_SECRET.length<32 || e.BETTER_AUTH_SECRET.startsWith("replace-with-")) process.exit(1)' || fail '请配置有效的 BETTER_AUTH_SECRET。'
if [[ $mode == existing ]]; then
  [[ -f $database && ! -L $database ]] || fail '未找到已有数据库。请确认数据已就位。'
else
  for f in "$database" "$database-wal" "$database-shm" "$database-journal"; do
    [[ ! -e $f && ! -L $f ]] || fail '目标已存在。已有库请使用 existing。'
  done
fi
port=$(run_api -e 'const p=Number(process.env.API_PORT ?? 8787); if (!Number.isInteger(p)||p<1||p>65535) process.exit(1); process.stdout.write(String(p))')
# 用户自行停下此前手动运行的 Bun。只管理本仓库的 systemd 服务。
if systemctl is-active --quiet folinel.service; then systemctl stop folinel.service; fi
listeners=$(ss -H -ltn "sport = :$port")
[[ -z $listeners ]] || fail "端口 $port 仍被占用。请先停止原 API 进程，再执行同一命令。"
install -d -m 0700 -o folinel -g folinel "$data"
if [[ $mode == existing ]]; then
  for f in "$database" "$database-wal" "$database-shm" "$database-journal"; do
    [[ ! -L $f ]] || fail '请使用本地普通 SQLite 文件。'
    if [[ -f $f ]]; then chown folinel:folinel "$f"; chmod 0600 "$f"; fi
  done
  run_api scripts/upgrade-sqlite.ts
else
  run_api scripts/init-sqlite.ts
fi
ln -sfnT "$release" "$base/current"
install -m 0644 "$repo/deploy/folinel.service" /etc/systemd/system/folinel.service
systemctl daemon-reload
systemctl enable --now folinel.service
for ((attempt=0; attempt<20; attempt++)); do
  if systemctl is-active --quiet folinel.service && curl -fsS --max-time 2 "http://127.0.0.1:$port/health" 2>/dev/null | grep -q '"status":"ok"'; then
    printf 'Folinel %s 已启动，本机健康检查通过。\n' "${revision:0:8}"
    exit 0
  fi
  sleep 1
done
fail '健康检查失败，请查看 journalctl -u folinel -n 60 --no-pager。'
