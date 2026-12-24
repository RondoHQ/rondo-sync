#!/usr/bin/env python3
"""Signal only while the last verified off-server backup is recent."""
import http.client
import json
from datetime import datetime, timezone, timedelta
from pathlib import Path
import re
import sys

BASE = Path.home() / 'Library/Application Support/Rondo Backup'
ENDPOINT = Path.home() / '.config/rondo-backup/heartbeat'


def recent(status, now):
    if status.get('state') not in ('running', 'success'):
        return False
    if not re.fullmatch(r'[0-9a-f]{64}', status.get('snapshot_id', '')):
        return False
    timestamp = datetime.fromisoformat(status['last_success_at'])
    return timedelta(0) <= now - timestamp < timedelta(hours=8)


def check():
    status = json.loads((BASE / 'status.json').read_text())
    if not recent(status, datetime.now(timezone.utc)):
        return False
    return ping(ENDPOINT)


def restored(report, now):
    if report.get('state') != 'success' or not report.get('sqlite'):
        return False
    if set(report.get('tables', {})) != {'rondo_prod', 'rondo_demo'}:
        return False
    return timedelta(0) <= now - datetime.fromisoformat(report['finished']) < timedelta(days=32)


def check_restore():
    report = json.loads((BASE / 'restore-check.json').read_text())
    return restored(report, datetime.now(timezone.utc)) and ping(ENDPOINT.with_name('restore-heartbeat'))


def ping(endpoint):
    path = endpoint.read_text().strip()
    if not re.fullmatch(r'/api/0/organizations/[\w-]+/heartbeat_check/[a-f0-9-]{36}/', path):
        return False
    conn = http.client.HTTPSConnection('errors.rondo.club', timeout=15)
    try:
        conn.request('POST', path, body=b'')
        response = conn.getresponse()
        data = json.load(response)
        return response.status in (200, 201) and (data.get('isUp') or data.get('is_up'))
    finally:
        conn.close()


if __name__ == '__main__':
    failed = []
    for test in (check, check_restore):
        try:
            if not test():
                failed.append(test.__name__)
        except Exception as exc:
            failed.append(test.__name__ + ' ' + type(exc).__name__)
    if failed:
        sys.exit('Heartbeat withheld or unavailable: ' + ', '.join(failed))
