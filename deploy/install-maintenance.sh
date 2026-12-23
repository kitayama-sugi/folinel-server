#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo '请在服务器上以 root 执行。' >&2; exit 1; }
command -v python3 >/dev/null || { echo '请先安装 python3，再安装维护服务。' >&2; exit 1; }
source_dir=$(cd "$(dirname "$0")" && pwd -P)
[[ -L /opt/folinel/current ]] || { echo '未找到 Folinel 当前发布目录。' >&2; exit 1; }
# 运维脚本直接从 /opt/folinel/current/deploy 运行，随版本原子切换；清理历史静态副本。
rm -f /opt/folinel/prune-releases.py /opt/folinel/alert_dispatch.py \
  /opt/folinel/check-health.py /opt/folinel/backup-databases.py
install -d -m 0750 /var/lib/folinel-monitor
install -d -m 0700 /var/lib/folinel-backup
if id -u caddy >/dev/null 2>&1; then
  install -d -m 0755 -o caddy -g caddy /var/log/caddy
fi
install -m 0644 "$source_dir/lateron-maintenance.service" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-maintenance.timer" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-monitor.service" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-monitor.timer" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-backup.service" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-backup.timer" /etc/systemd/system/
install -m 0644 "$source_dir/lateron-backup-trigger.path" /etc/systemd/system/
install -d -m 0755 /etc/systemd/journald.conf.d
install -m 0644 "$source_dir/lateron-journald.conf" /etc/systemd/journald.conf.d/60-lateron-storage.conf
systemctl daemon-reload
systemctl enable --now lateron-maintenance.timer lateron-monitor.timer lateron-backup.timer lateron-backup-trigger.path
systemctl restart systemd-journald
journalctl --rotate --vacuum-size=512M --vacuum-time=14d
