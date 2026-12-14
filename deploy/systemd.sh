#!/usr/bin/env bash
set -euo pipefail
umask 022
fail() { printf '%s\n' "$*" >&2; exit 1; }
case ${1:-} in config|new|existing|reset) mode=$1 ;; *) fail '用法：bash deploy/systemd.sh config|new|existing|reset' ;; esac
[[ $EUID == 0 ]] || fail '请以 root 执行。'
repo=$(cd "$(dirname "$0")/.." && pwd -P)
config=/etc/folinel/api.env
data=/var/lib/folinel
database=$data/folinel.sqlite
content=/var/lib/folinel-crdt
base=/opt/folinel
getent group folinel >/dev/null || groupadd --system folinel
id -u folinel >/dev/null 2>&1 || useradd --system --gid folinel --home-dir "$data" --no-create-home --shell /usr/sbin/nologin folinel
if [[ $mode == config ]]; then
  install -d -m 0750 -o root -g folinel /etc/folinel
  if [[ ! -e $config ]]; then
    secret=$(openssl rand -hex 32)
    sed -e "s|^SQLITE_DATABASE_PATH=.*|SQLITE_DATABASE_PATH=$database|" -e "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$secret|" "$repo/apps/api/.env.example" > "$config"
  fi
  [[ -f $config && ! -L $config ]] || fail '配置必须是普通文件。'
  chown root:folinel "$config"; chmod 0640 "$config"
  echo '请核对 /etc/folinel/api.env 中的域名、SMTP 和数据库路径。'
  exit 0
fi
[[ -f $config && ! -L $config ]] || fail '请先执行 config。'
[[ ! -L $data && ! -L $content ]] || fail '数据目录不能是符号链接。'
if [[ $mode == reset ]]; then
  [[ ${FOLINEL_ALLOW_DATA_RESET:-} == 1 ]] || fail 'reset 会删除全部账号和阅读数据；显式设置 FOLINEL_ALLOW_DATA_RESET=1 才可执行。'
fi
install -d -m 0755 "$base" "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9 || fail '另一次部署正在运行。'
release=${FOLINEL_RELEASE_DIR:-$base/releases/$(date -u +%Y%m%d%H%M%S)-crdt}
if [[ -z ${FOLINEL_RELEASE_DIR:-} ]]; then bash "$repo/deploy/build-release.sh" "$release"; fi
[[ -f $release/.folinel-managed-release && -x $release/bun && -x $release/apps/crdt_sync/bundle/bin/crdt_sync && -s $release/apps/admin/dist/index.html ]] || fail '发布产物不完整，未停服。'
run_api() { runuser -u folinel -- env -i HOME="$data" PATH=/usr/bin:/bin NODE_ENV=production "$release/bun" --env-file="$config" "$@"; }
cd "$release/apps/api"
run_api -e 'if(process.env.SQLITE_DATABASE_PATH!=="/var/lib/folinel/folinel.sqlite")process.exit(1)' || fail '数据库路径必须是 /var/lib/folinel/folinel.sqlite。'
run_api -e 'if((process.env.BETTER_AUTH_SECRET?.length??0)<32)process.exit(1)' || fail '认证密钥无效。'
if [[ $mode == new ]]; then [[ ! -e $database ]] || fail '账号库已存在，拒绝覆盖。'; fi
if [[ $mode == existing ]]; then [[ -f $database && ! -L $database ]] || fail '未找到当前账号库。'; fi
for unit in folinel-crdt.service folinel-turso.service folinel.service; do
  if systemctl cat "$unit" >/dev/null 2>&1; then systemctl stop "$unit"; fi
done
if [[ $mode == reset ]]; then
  # 精确、显式清空 Folinel 的数据，不创建备份，不涉及配置、官网和其它项目。
  python3 "$repo/deploy/reset-data.py"
fi
install -d -m 0700 -o folinel -g folinel "$data" "$content"
if [[ $mode == existing ]]; then run_api scripts/upgrade-sqlite.ts; else run_api scripts/init-sqlite.ts; fi
ln -sfnT "$release" "$base/current"
install -m 0644 "$repo/deploy/folinel.service" /etc/systemd/system/folinel.service
install -m 0644 "$repo/deploy/folinel-crdt.service" /etc/systemd/system/folinel-crdt.service
systemctl disable folinel-turso.service 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now folinel.service folinel-crdt.service
for ((attempt=0; attempt<20; attempt++)); do
  if curl -fsS http://127.0.0.1:8787/health >/dev/null 2>&1 && curl -fsS http://127.0.0.1:8790/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:8787/health
curl -fsS http://127.0.0.1:8790/health
echo 'Folinel API 与 CRDT 已启动；请发布同版本 Caddy 配置和 Flutter 客户端。'
