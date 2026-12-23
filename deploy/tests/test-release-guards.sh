#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../release-guards.sh"
base=$(mktemp -d)
trap 'rm -rf -- "$base"' EXIT
database=$base/folinel.sqlite
library=$base/library.sqlite
reject() { if "$@"; then echo "不应通过：$*" >&2; exit 1; fi; }

check_files new "$database" "$library"
reject check_files existing "$database" "$library"
touch "$library-wal"
reject check_files new "$database" "$library"
rm "$library-wal"
echo account > "$database"
reject check_files existing "$database" "$library"
touch "$library"
reject check_files existing "$database" "$library"
echo library > "$library"
reject check_files new "$database" "$library"
ln -s "$base/missing" "$library-journal"
reject check_files existing "$database" "$library"
rm "$library-journal"
check_files existing "$database" "$library"

run_api() { echo "$state"; }
run_crdt() { [[ $1 == check && $valid == yes ]]; }
systemctl() { echo "$*" >> "$base/events"; }
wait_healthy() { echo healthy >> "$base/events"; }
units=$base/units
previous=$base/previous
mkdir "$units" "$previous" "$base/next"
ln -s "$base/next" "$base/current"
stopping=yes
state=current
valid=yes
rollback=yes
for reason in incompatible missing invalid compatible; do
  saved=$(mktemp -d "$base/units.XXXXXX")
  touch "$saved/lateron.service" "$saved/lateron-crdt.service"
  case $reason in
    incompatible) state=pending ;;
    missing) state=current; mv "$library" "$library.old" ;;
    invalid) mv "$library.old" "$library"; valid=no ;;
    compatible) valid=yes ;;
  esac
  if (trap finish_deploy EXIT; exit 9); then exit 1; else [[ $? == 9 ]]; fi
  if [[ $reason == compatible ]]; then
    [[ $(readlink "$base/current") == "$previous" && -f $units/lateron-crdt.service ]]
    grep -q '^healthy$' "$base/events"
  else
    [[ $(readlink "$base/current") == "$base/next" ]]
    reject grep -q '^start ' "$base/events"
  fi
done
echo '部署预检与恢复隔离测试通过。'
