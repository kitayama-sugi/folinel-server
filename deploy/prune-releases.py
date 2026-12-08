#!/usr/bin/env python3
"""清理工具管理的旧发布目录；默认只预览，保护当前及仍在运行的版本。"""
import argparse
import fcntl
import json
import shutil
import time
from pathlib import Path

MARKER = '.folinel-managed-release'


def candidates(root, keep=3, min_age_days=7, now=None):
    if keep < 2 or min_age_days < 1:
        raise ValueError('至少保留两个版本和一天回滚时间')
    releases = (root / 'releases').resolve(strict=True)
    current = (root / 'current').resolve(strict=True)
    if current.parent != releases or not current.is_dir():
        raise ValueError('当前版本不在发布目录内')
    protected = {current}
    for process in Path('/proc').iterdir():
        if not process.name.isdigit():
            continue
        for entry in ('cwd', 'exe'):
            try:
                target = (process / entry).resolve(strict=True)
                if target.is_relative_to(releases):
                    protected.add(releases / target.relative_to(releases).parts[0])
            except (OSError, RuntimeError, IndexError):
                pass
    managed = []
    for path in releases.iterdir():
        marker = path / MARKER
        if path.is_symlink() or not path.is_dir() or marker.is_symlink():
            continue
        if marker.is_file() and marker.read_text().strip() == 'folinel-release-v1':
            managed.append(path)
    managed.sort(key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
    protected.update(managed[:keep])
    cutoff = (time.time() if now is None else now) - min_age_days * 86400
    return [p for p in managed if p not in protected and p.stat().st_mtime < cutoff]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path('/opt/folinel'))
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    with (args.root / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        selected = candidates(args.root)
        for path in selected:
            if args.apply:
                shutil.rmtree(path)
        print(json.dumps({'applied': args.apply, 'releases': [p.name for p in selected]}))


if __name__ == '__main__':
    main()
