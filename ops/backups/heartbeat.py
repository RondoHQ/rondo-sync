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
    path = ENDPOINT.read_text().strip()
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
    try:
        ok = check()
    except Exception as exc:
        print(type(exc).__name__, file=sys.stderr)
        ok = False
    if not ok:
        sys.exit('Backup heartbeat withheld or unavailable')
