#!/usr/bin/python3
"""Forced SSH command. Only emit normalized security records from trusted units."""
import ipaddress
import json
import os
import re
import subprocess
import time

def events(row):
    if row.get('_UID') != '0':
        return
    msg = row.get('MESSAGE')
    if not isinstance(msg, str):
        return
    unit = row.get('_SYSTEMD_UNIT')
    if unit == 'rondo-security.service' and row.get('SYSLOG_IDENTIFIER') == 'python3':
        if msg.startswith('RONDO-AUDIT '):
            event = msg[12:]
            if re.fullmatch(r'(?:check|(?:admin|app_password)_(?:added|removed)|files_(?:added|changed|removed)|(?:sync|wordpress)_rejected|sensitive_(?:success|blocked)|(?:nginx|wordpress|integrity)_failure) [0-9]{1,10}', event):
                kind, count = event.split()
                yield kind, int(count), ''
        return
    if unit != 'ssh.service' or row.get('SYSLOG_IDENTIFIER') not in ('sshd', 'sshd-session'):
        return
    match = re.match(r'^(Accepted publickey for|Failed publickey for|Invalid user) (.+?) from ([0-9a-fA-F.:]+) port ', msg)
    if not match:
        return
    method, user, addr = match.groups()
    if user == 'rondo-audit' and method == 'Accepted publickey for':
        return
    if user not in ('ubuntu','root','rondo-prod','rondo-demo','rondo-sync','rondo-backup'):
        user = 'other'
    try:
        addr = str(ipaddress.ip_address(addr))
    except ValueError:
        return
    yield ('ssh_login' if method.startswith('Accepted') else 'ssh_denied'), 1, user+' '+addr


def main():
    arg = os.environ.get('SSH_ORIGINAL_COMMAND','')
    if not re.fullmatch(r'[0-9]{10}',arg):
        raise SystemExit(2)
    now = int(time.time())
    start = max(int(arg),now - 7*86400)
    cmd = ['/usr/bin/journalctl','--no-pager','--quiet','-o','json',
           '--since=@'+str(start),'--until=@'+str(now),
           '-u','ssh.service','-u','rondo-security.service']
    with subprocess.Popen(cmd,stdout=subprocess.PIPE) as proc:
        for line in proc.stdout:
            row = json.loads(line)
            for kind, number, detail in events(row):
                print(json.dumps([int(row['__REALTIME_TIMESTAMP']),kind,number,detail]))
        if proc.wait():
            raise SystemExit(1)


if __name__ == '__main__':
    main()
