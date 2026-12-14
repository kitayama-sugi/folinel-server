"""仅供已授权的停服重建：删除明确的 Folinel 数据目标，不做备份或迁入。"""
import os
import pathlib
import shutil

if os.environ.get("FOLINEL_ALLOW_DATA_RESET") != "1" or os.geteuid() != 0:
    raise SystemExit("未授权清空 Folinel 数据。")

files = [pathlib.Path(base + suffix)
         for base in ("/var/lib/folinel/folinel.sqlite", "/var/lib/folinel-crdt/library.sqlite")
         for suffix in ("", "-wal", "-shm", "-journal")]
directories = [pathlib.Path(value) for value in
               ("/var/lib/folinel-turso/content", "/var/backups/folinel")]
# 所有目标先检查，拒绝通过符号链接触碰其它项目。
for target in files + directories:
    if any(parent.is_symlink() for parent in [target, *target.parents]):
        raise SystemExit(f"拒绝符号链接：{target}")
for target in files:
    if target.exists() and not target.is_file(): raise SystemExit(f"不是普通文件：{target}")
for target in directories:
    if target.exists() and not target.is_dir(): raise SystemExit(f"不是目录：{target}")
for target in files:
    if target.exists():
        target.unlink()
for target in directories:
    if target.exists():
        shutil.rmtree(target)
print("已删除 Folinel 账号库、内容副本与指定备份目录。")
