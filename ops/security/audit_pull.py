#!/usr/bin/python3
"""Independent collector for yolo1 (Python 3.6). No server-supplied SQL or filenames."""
import http.client
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import time

BASE = Path('/var/lib/rondo-audit')
KINDS = {'check','ssh_login','ssh_denied','admin_added','admin_removed','app_password_added',
         'app_password_removed','files_added','files_removed','files_changed','sync_rejected',
         'wordpress_rejected','sensitive_success','sensitive_blocked','integrity_failure',
         'nginx_failure','wordpress_failure'}


def ingest(db, lines, now):
    db.execute('''CREATE TABLE IF NOT EXISTS events(
        stamp INTEGER, event TEXT, value INTEGER, detail TEXT, received INTEGER,
        PRIMARY KEY(stamp,event,value,detail))''')
    occurrences = {}
    for line in lines:
        stamp, kind, value, detail = json.loads(line)
        if not (type(stamp) is int and (now-8*86400)*1000000 <= stamp <= (now+120)*1000000
                and kind in KINDS and type(value) is int and 0 <= value < 10**10
                and isinstance(detail,str) and len(detail) < 70):
            raise ValueError('Unexpected audit record')
        if kind.startswith('ssh_'):
            if not re.fullmatch(r'(ubuntu|root|rondo-(?:prod|demo|backup|sync)|other) [0-9a-fA-F.:]+',detail):
                raise ValueError('Unexpected login record')
        elif detail:
            raise ValueError('Unexpected extra field')
        # journald can stamp multiple password changes for one user with
        # the same microsecond. Each pull includes the entire timestamp.
        if kind in ('app_password_added', 'app_password_removed'):
            key = stamp, kind, value
            occurrences[key] = occurrences.get(key, 0) + 1
            if occurrences[key] > 1:
                detail = 'occurrence %d' % occurrences[key]
        db.execute('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?)',(stamp,kind,value,detail,now))
    db.execute('DELETE FROM events WHERE received < ?', (now-90*86400,))
    db.execute('INSERT OR REPLACE INTO checkpoint VALUES (1,?)',(now,))


def ping():
    path = (BASE/'heartbeat').read_text().strip()
    if not re.fullmatch(r'/api/0/organizations/[\w-]+/heartbeat_check/[a-f0-9-]{36}/', path):
        raise ValueError('Invalid monitor endpoint')
    client = http.client.HTTPSConnection('errors.rondo.club', timeout=10)
    try:
        client.request('POST',path,body=b'')
        response = client.getresponse()
        data = json.loads(response.read())
        if response.status not in (200,201) or not (data.get('isUp') or data.get('is_up')):
            raise RuntimeError('Monitor rejected check')
    finally:
        client.close()


def main():
    db = sqlite3.connect(str(BASE/'events.sqlite'))
    db.execute('CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, through INTEGER)')
    now = int(time.time())
    last = db.execute('SELECT through FROM checkpoint WHERE id=1').fetchone()
    since = (last[0] - 120) if last else (now - 3600)
    args = ['/usr/bin/ssh','-F','/dev/null','-i',str(BASE/'pull'),'-oBatchMode=yes',
            '-oIdentitiesOnly=yes','-oStrictHostKeyChecking=yes','-oConnectTimeout=8',
            '-oUserKnownHostsFile='+str(BASE/'known_hosts'),'rondo-audit@81.24.6.19',str(since)]
    raw = subprocess.check_output(args, timeout=35)
    with db:
        ingest(db,raw.splitlines(),now)
    recent = db.execute("SELECT max(stamp) FROM events WHERE event='check'").fetchone()[0]
    if not recent or recent < (now-360)*1000000:
        raise RuntimeError('No fresh source check')
    ping()


if __name__ == '__main__':
    main()
