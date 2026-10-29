#!/usr/bin/env python3
"""Explicit private snapshots and stopped-service restore; no scheduling."""
import argparse
from collections import deque
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile

BASE = Path('/opt/openwebui')
PROJECT = 'anywhere-openwebui'


def compose(args, **kwargs):
    return subprocess.run(['docker', 'compose', '-p', PROJECT, '-f', str(BASE / 'current/compose.yaml'), *args], check=True, **kwargs)


def container_running():
    result = compose(['ps', '--status', 'running', '-q'], capture_output=True, text=True)
    return bool(result.stdout.strip())


def assert_stopped():
    if container_running():
        raise ValueError('Stop the dedicated Open WebUI service before a restorable snapshot or restore')


def sqlite_backup(source, destination):
    source, destination = Path(source), Path(destination)
    if source.is_symlink() or not source.is_file():
        raise ValueError('SQLite source must be a regular file')
    fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    os.close(fd)
    try:
        # Connection context managers only finish transactions. Close both
        # handles before snapshot traversal so WAL/SHM lifetime is deterministic.
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live, closing(sqlite3.connect(destination)) as backup:
            with backup:
                live.backup(backup)
                if backup.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                    raise ValueError('SQLite backup integrity check failed')
    except BaseException:
        destination.unlink(missing_ok=True)
        raise


def tree_files(root):
    files = []
    for path in sorted(root.rglob('*')):
        if path.is_symlink() or (not path.is_dir() and not path.is_file()):
            raise ValueError('Snapshot must contain only regular files and directories')
        if path.is_file():
            files.append(path)
    return files


def cache_link_file(path, cache):
    """Resolve file links without letting any hop leave the real cache directory."""
    if cache.is_symlink() or not cache.is_dir():
        raise ValueError('Cache root must be a regular directory')
    try:
        pending = deque(path.relative_to(cache).parts)
        if not pending:
            raise ValueError('Cache root must not be a symlink')
        current, links = cache, 0
        while pending:
            part = pending.popleft()
            if part == '..':
                if current == cache:
                    raise ValueError('Cache link traverses outside cache')
                current = current.parent
                continue
            candidate = current / part
            info = candidate.lstat()
            if stat.S_ISLNK(info.st_mode):
                links += 1
                if links > 40:
                    raise ValueError('Cache link cycle or excessive chain')
                target = Path(os.readlink(candidate))
                if target.is_absolute():
                    target = target.relative_to(cache)
                    current = cache
                pending.extendleft(reversed(target.parts))
            else:
                current = candidate
                if pending and not stat.S_ISDIR(info.st_mode):
                    raise ValueError('Cache link traverses a non-directory')
        if not stat.S_ISREG(current.lstat().st_mode):
            raise ValueError('Cache link must resolve to a regular file')
        return current
    except OSError:
        raise ValueError('Unresolvable cache link') from None


def snapshot(destination, base=BASE):
    """A stopped service makes webui.db, Pipe mappings, uploads and config one point in time.

    sqlite_backup itself supports a live WAL database, but a live multi-file copy
    cannot promise a consistent mapping/config pair. Never label it restorable.
    """
    base, destination = Path(base), Path(destination)
    assert_stopped()
    if destination.exists() or destination.is_symlink() or not destination.parent.is_dir():
        raise ValueError('Use a new snapshot directory under an existing protected parent')
    if stat.S_IMODE(destination.parent.stat().st_mode) != 0o700:
        raise ValueError('Snapshot parent must be mode0700')
    locks = []
    stage = None
    try:
        # No Pipe may still be writing a mapping after the container stops.
        for path in sorted((base / 'data/anywhere').glob('*.lock')):
            fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
            locks.append(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        stage = Path(tempfile.mkdtemp(prefix='.snapshot-', dir=destination.parent))
        for name in ('data', 'private'):
            source = base / name
            if source.is_symlink() or not source.is_dir():
                raise ValueError('Missing protected snapshot source')
            for item in [source, *source.rglob('*')]:
                linked = item.is_symlink()
                resolved = cache_link_file(item, base / 'data/cache') if linked else item
                if not resolved.is_dir() and not resolved.is_file():
                    raise ValueError('No special files in snapshot sources')
                target = stage / item.relative_to(base)
                if linked:
                    shutil.copyfile(resolved, target, follow_symlinks=False)
                    target.chmod(0o600)
                elif item.is_dir():
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                elif item.name.endswith(('-wal', '-shm', '.lock')):
                    continue
                elif item.suffix in ('.db', '.sqlite3'):
                    sqlite_backup(item.resolve(), target)
                else:
                    shutil.copyfile(item, target)
                    target.chmod(0o600)
        manifest = {'release': (base / 'current').resolve().name, 'consistent': 'stopped-service', 'files': {str(path.relative_to(stage)): hashlib.sha256(path.read_bytes()).hexdigest() for path in tree_files(stage)}}
        (stage / 'snapshot.json').write_text(json.dumps(manifest, sort_keys=True, indent=2) + '\n')
        (stage / 'snapshot.json').chmod(0o600)
        # A foreign restart invalidates the multi-file snapshot.
        assert_stopped()
        stage.rename(destination)
        stage = None
        return destination
    finally:
        if stage:
            shutil.rmtree(stage)
        for fd in locks:
            os.close(fd)


def restore(source, base=BASE):
    base, source = Path(base), Path(source)
    assert_stopped()
    if source.is_symlink() or not source.is_dir() or stat.S_IMODE(source.stat().st_mode) != 0o700:
        raise ValueError('Protected regular snapshot directory required')
    manifest = json.loads((source / 'snapshot.json').read_text())
    files = tree_files(source)
    actual = {str(path.relative_to(source)): hashlib.sha256(path.read_bytes()).hexdigest() for path in files if path.name != 'snapshot.json'}
    if manifest.get('consistent') != 'stopped-service' or manifest.get('files') != actual:
        raise ValueError('Snapshot checksum mismatch')
    if not isinstance(manifest.get('release'), str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}', manifest['release']):
        raise ValueError('Invalid retained release name')
    release = base / 'releases' / manifest['release']
    if not release.is_dir() or release.is_symlink() or release.parent != base / 'releases':
        raise ValueError('Retained original release required')
    # Preserve the displaced complete state; never overwrite a recovery copy.
    quarantine = Path(tempfile.mkdtemp(prefix='before-restore-', dir=base / 'backups'))
    for name in ('data', 'private'):
        current = base / name
        if current.is_symlink() or not current.is_dir():
            raise ValueError('Refuse unexpected live state path')
        shutil.copytree(source / name, base / (name + '.restore'))
    displaced, installed = [], []
    try:
        assert_stopped()
        for name in ('data', 'private'):
            (base / name).rename(quarantine / name)
            displaced.append(name)
            (base / (name + '.restore')).rename(base / name)
            installed.append(name)
        link = base / 'current'
        if not link.is_symlink():
            raise ValueError('Current release must be a managed symlink')
        temporary = base / 'current.restore'
        temporary.symlink_to(release)
        temporary.replace(link)
    except BaseException:
        for name in reversed(displaced):
            if name in installed:
                shutil.rmtree(base / name)
            (quarantine / name).rename(base / name)
        raise
    return quarantine


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    for operation in ('snapshot', 'restore'):
        commands.add_parser(operation).add_argument('path', type=Path)
    args = parser.parse_args()
    try:
        path = snapshot(args.path) if args.operation == 'snapshot' else restore(args.path)
        print(path)
        return 0
    except (ValueError, OSError, sqlite3.Error, subprocess.CalledProcessError):
        print('State operation failed; preserve protected state and inspect stopped-service prerequisites', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
