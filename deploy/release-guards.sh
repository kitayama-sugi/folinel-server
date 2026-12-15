#!/usr/bin/env bash
# 由 systemd.sh 加载；预检和恢复共用相同的版本门槛。
check_files() {
  local mode=$1 file suffix
  shift
  for file in "$@"; do
    for suffix in '' -shm -wal -journal; do
      [[ ! -L $file$suffix ]] || return 1
      if [[ $mode == new ]]; then
        [[ ! -e $file$suffix ]] || return 1
      elif [[ -z $suffix ]]; then
        [[ -f $file && -s $file ]] || return 1
      elif [[ -e $file$suffix ]]; then
        [[ -f $file$suffix ]] || return 1
      fi
    done
  done
}

check_existing() {
  check_files existing "$database" "$library" || return 1
  run_crdt check || return 1
  run_api scripts/check-sqlite.ts
}

wait_healthy() {
  local attempt
  for ((attempt=0; attempt<20; attempt++)); do
    if systemctl is-active --quiet folinel.service && systemctl is-active --quiet folinel-crdt.service &&
      curl -fsS --max-time 2 http://127.0.0.1:8787/health >/dev/null 2>&1 &&
      curl -fsS --max-time 2 http://127.0.0.1:8790/health >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

restore_previous() {
  # 仅恢复原本运行的、无迁移的 existing 部署；绝不让旧版适配器误建空库。
  [[ $rollback == yes && -d $previous ]] || return 1
  [[ $(check_existing) == current ]] || return 1
  ln -sfnT "$previous" "$base/current" || return 1
  install -m 0644 "$saved/folinel.service" "$saved/folinel-crdt.service" "$units/" || return 1
  systemctl daemon-reload || return 1
  systemctl start folinel.service folinel-crdt.service || return 1
  wait_healthy
}

finish_deploy() {
  local status=$?
  trap - EXIT INT TERM HUP
  if ((status != 0)) && [[ $stopping == yes ]]; then
    if systemctl stop folinel-crdt.service folinel.service && restore_previous; then
      echo '发布失败，已恢复原版本并通过双服务检查。' >&2
    else
      echo '发布失败，未确认旧版本兼容或恢复失败；请人工检查两个服务和数据库，勿执行 reset。' >&2
    fi
  fi
  rm -f -- "$saved/folinel.service" "$saved/folinel-crdt.service"
  rmdir -- "$saved"
  exit "$status"
}
