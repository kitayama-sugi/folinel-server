#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo '请在服务器上以 root 执行。' >&2; exit 1; }
command -v python3 >/dev/null || { echo '请先安装 python3，再安装维护服务。' >&2; exit 1; }
source_dir=$(cd "$(dirname "$0")" && pwd -P)
[[ -L /opt/folinel/current ]] || { echo '未找到 Folinel 当前发布目录。' >&2; exit 1; }
install -m 0755 "$source_dir/prune-releases.py" /opt/folinel/prune-releases.py
install -m 0755 "$source_dir/alert_dispatch.py" /opt/folinel/alert_dispatch.py
install -m 0755 "$source_dir/check-health.py" /opt/folinel/check-health.py
install -m 0755 "$source_dir/backup-databases.py" /opt/folinel/backup-databases.py
install -d -m 0750 /var/lib/folinel-monitor
install -d -m 0700 /var/lib/folinel-backup
if id -u caddy >/dev/null 2>&1; then
  install -d -m 0755 -o caddy -g caddy /var/log/caddy
fi
install -m 0644 "$source_dir/folinel-maintenance.service" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-maintenance.timer" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-monitor.service" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-monitor.timer" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-backup.service" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-backup.timer" /etc/systemd/system/
install -m 0644 "$source_dir/folinel-backup-trigger.path" /etc/systemd/system/
install -d -m 0755 /etc/systemd/journald.conf.d
install -m 0644 "$source_dir/folinel-journald.conf" /etc/systemd/journald.conf.d/60-folinel-storage.conf
systemctl daemon-reload
systemctl enable --now folinel-maintenance.timer folinel-monitor.timer folinel-backup.timer folinel-backup-trigger.path
systemctl restart systemd-journald
journalctl --rotate --vacuum-size=512M --vacuum-time=14d
