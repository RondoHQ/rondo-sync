#!/usr/bin/env python3
"""Verify a real encrypted snapshot monthly without contacting production."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone, timedelta
from contextlib import closing

BASE = Path.home() / 'Library/Application Support/Rondo Backup'
CONFIG = Path.home() / '.config/rondo-backup'
REPORT = BASE / 'restore-check.json'
DOCKER = ['/opt/homebrew/bin/docker', '--context', 'colima-dev']
SITES = {'rondo_prod': 'rondo.svawc.nl', 'rondo_demo': 'demo.rondo.club'}


def require(ok, label):
    if not ok:
        raise ValueError(label)


def run(args, timeout=600, **kwargs):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          timeout=timeout, check=True, **kwargs).stdout


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def validate_mysql(folder, manifest):
    name = 'rondo-restore-' + os.urandom(8).hex()
    require(set(manifest) == set(SITES), 'unexpected sites')
    counts = {}
    try:
        run(DOCKER + ['run', '--pull=never', '--network', 'none', '--rm', '-d',
                      '--name', name, '--tmpfs', '/var/lib/mysql:size=2600m',
                      '-e', 'MYSQL_ALLOW_EMPTY_PASSWORD=yes', 'mysql:8.4',
                      '--skip-log-bin', '--innodb-flush-log-at-trx-commit=2'])
        cmd = DOCKER + ['exec', '-i', name, 'mysql', '--binary-mode', '-uroot', '-BN']
        for attempt in range(60):
            try:
                # The entrypoint starts a temporary server during initialization.
                run(DOCKER + ['exec', name, 'sh', '-c', 'test "$(cat /proc/1/comm)" = mysqld'])
                run(cmd, input=b'SELECT 1;')
                break
            except subprocess.CalledProcessError:
                time.sleep(2)
        else:
            raise TimeoutError('MySQL startup')
        for db, host in SITES.items():
            path = folder / (db + '.sql')
            require(sha(path) == manifest[db]['sha256'], 'SQL digest')
            run(cmd, input=f'CREATE DATABASE {db} CHARACTER SET utf8mb4;'.encode())
            with path.open('rb') as stream:
                run(cmd + [db], stdin=stream, timeout=1800)
            tables = run(cmd + [db], input=b'SHOW TABLES;').decode().splitlines()
            require(len(tables) == manifest[db]['tables'], 'table count')
            options, = [t for t in tables if re.fullmatch(r'\w+_options', t)]
            query = f"SELECT option_value FROM {options} WHERE option_name IN ('home','siteurl');"
            urls = run(cmd + [db], input=query.encode()).decode().splitlines()
            require(len(urls) == 2 and all(u.rstrip('/') == 'https://' + host for u in urls),
                    'site identity')
            counts[db] = len(tables)
        return counts
    finally:
        subprocess.run(DOCKER + ['rm', '-f', name], capture_output=True, timeout=60)
        require(not run(DOCKER + ['ps', '-aq', '--filter', 'name=' + name]).strip(), 'container cleanup')


def verify(folder, status):
    snapshot = status['snapshot_id']
    require(re.fullmatch('[a-f0-9]{64}', snapshot), 'snapshot ID')
    age = datetime.now(timezone.utc) - datetime.fromisoformat(status['last_success_at'])
    require(timedelta() <= age < timedelta(hours=8), 'backup age')
    export = status['source_export']
    require(shutil.disk_usage(folder).free > export['bytes'] + 6 * 1024**3, 'disk space')
    run(['/opt/homebrew/bin/restic', 'restore', snapshot, '--target', str(folder), '--verify'],
        env=dict(os.environ, RESTIC_REPOSITORY=str(BASE/'repository'),
                 RESTIC_PASSWORD_FILE=str(CONFIG/'password'), RESTIC_CACHE_DIR=str(BASE/'restic-cache')),
        timeout=3600)
    archive, = folder.rglob('srv1.tar')
    require(sha(archive) == export['sha256'] == json.loads(archive.with_name('export.json').read_text())['sha256'],
            'export digest')
    with tarfile.open(archive, 'r:') as tar:
        manifest = json.load(tar.extractfile('./manifest.json'))

        def copy_entry(member, destination):
            info = tar.getmember('./databases/' + member)
            require(info.isfile(), 'non-file member')
            with tar.extractfile(info) as src, destination.open('xb') as out:
                shutil.copyfileobj(src, out)

        count = 0
        for key, info in manifest['sqlite'].items():
            if info['empty']:
                continue
            path = folder / 'db.sqlite'
            copy_entry('sqlite/' + key, path)
            with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
                require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)], 'SQLite integrity')
            path.unlink()
            count += 1
        require(count == export['sqlite_databases'] and count > 0, 'SQLite count')
        for db in SITES:
            copy_entry('mysql/' + db + '.sql', folder / (db + '.sql'))
    return dict(snapshot=snapshot[:12], sqlite=count, tables=validate_mysql(folder, manifest['mysql']))


def main():
    os.umask(0o077)
    now = datetime.now().astimezone()
    month = now.strftime('%Y-%m')
    with (BASE / 'restore.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prev = json.loads(REPORT.read_text()) if REPORT.exists() else {}
        if prev.get('month') == month and prev.get('state') == 'success':
            return
        result = dict(state='failure', month=month, started=now.isoformat())
        try:
            with tempfile.TemporaryDirectory(dir='/private/tmp', prefix='rondo-check-db-') as tmp:
                result.update(verify(Path(tmp), json.loads((BASE/'status.json').read_text())))
            result['state'] = 'success'
        except Exception as exc:
            result['error'] = type(exc).__name__
        finally:
            result['finished'] = datetime.now().astimezone().isoformat()
            temp = REPORT.with_suffix('.tmp')
            temp.write_text(json.dumps(result) + '\n')
            temp.replace(REPORT)
        if result['state'] != 'success':
            sys.exit('Restore check failed: ' + result['error'])


if __name__ == '__main__':
    main()
