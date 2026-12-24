"""Minute-by-minute Rondo security checks. Run from the systemd timer."""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

STATE = Path('/var/lib/rondo-security/state.json')
LOG = Path('/var/log/nginx/rondo-security.log')
RECIPIENT = Path('/etc/rondo-security-recipient')
EVENTS = {'sensitive_success', 'sensitive_blocked', 'sync_rejected', 'wordpress_rejected'}
WP = r'''
global $wpdb;
$items = [];
foreach (get_users(["role"=>"administrator","fields"=>"ID"]) as $id)
    $items[] = "administrator user ".intval($id);
foreach ($wpdb->get_col("SELECT DISTINCT user_id FROM $wpdb->usermeta WHERE meta_key=\"_application_passwords\"") as $id)
    foreach (WP_Application_Passwords::get_user_application_passwords($id) as $p)
        $items[] = "application password user ".intval($id)." ".$p["uuid"];
echo json_encode($items);
'''
SEND = r'''
require('dotenv').config({quiet:true});
const {Lettermint}=require('lettermint');
const {to,text}=JSON.parse(require('fs').readFileSync(0,'utf8'));
const mail=new Lettermint({apiToken:process.env.LETTERMINT_API_TOKEN});
mail.email.from('Rondo Security <'+process.env.LETTERMINT_FROM_EMAIL+'>')
.to(to).subject('[Rondo] Security alert').text(text).send()
.then(r=>{if(!r?.message_id && !r?.id)process.exitCode=1})
.catch(()=>{process.exitCode=1});
'''

def account(user, cwd, command, stdin=''):
    # No application or application-controlled environment is loaded as root.
    return subprocess.run(['/usr/sbin/runuser', '-u', user, '--', *command],
                          cwd=cwd, input=stdin, text=True, capture_output=True,
                          check=True, timeout=25).stdout

def snapshot():
    data = json.loads(account('rondo-prod', '/srv/rondo-prod/public_html',
                      ['/usr/local/bin/wp','--skip-plugins','--skip-themes','eval',WP]))
    if not isinstance(data, list) or not all(re.fullmatch(
            r'administrator user \d+|application password user \d+ [a-fA-F0-9-]{36}', x)
            for x in data):
        raise ValueError('Invalid WordPress inventory')
    return sorted(data)

def read_log(log, cursor):
    counts = {}
    with log.open('rb') as current:
        inode = os.fstat(current.fileno()).st_ino
        def consume(stream, offset):
            if os.fstat(stream.fileno()).st_size >= offset:
                stream.seek(offset)
            for line in stream:
                event = line.decode('ascii','replace').strip().split(' ')[-1]
                if event in EVENTS:
                    counts[event] = counts.get(event,0) + 1
        if cursor is None:
            current.seek(0,2)
        elif cursor[0] == inode:
            consume(current,cursor[1])
        else:
            old = Path(str(log)+'.1')
            if old.exists() and old.stat().st_ino == cursor[0]:
                with old.open('rb') as prior:
                    consume(prior,cursor[1])
            consume(current,0)
        return counts, [inode,current.tell()]

def update(state, items, counts, now):
    if items is not None:
        for item in set(items)-set(state.get('items',items)):
            label = item.split(' ',4)
            # Retain UUIDs for comparison only.
            counts['New ' + ' '.join(label[:4])] = counts.get('New ' + ' '.join(label[:4]),0)+1
        state['items'] = items
    bursts = [pair for pair in state.get('bursts',[]) if pair[0] > now-300]
    if 'sensitive_blocked' in counts:
        bursts.append([now,counts.pop('sensitive_blocked')])
    if sum(c for _,c in bursts) >= 10:
        counts['sensitive_blocked'] = sum(c for _,c in bursts)
        bursts = []
    state['bursts'] = bursts
    pending = state.setdefault('pending',{})
    for event,n in counts.items():
        pending[event] = pending.get(event,0)+n
    return {k:v for k,v in pending.items() if now-state.get('last',{}).get(k,0)>=900}

def deliver(alerts):
    to = RECIPIENT.read_text().strip()
    if not re.fullmatch(r'[\w.+-]+@[\w.-]+',to):
        raise ValueError('Invalid alert recipient')
    body = 'Rondo production security monitor\n'+time.strftime('%Y-%m-%d %H:%M %Z')+'\n'
    body += '\n'.join(f'{k} ({v})' for k,v in sorted(alerts.items()))
    body += '\nReview WordPress access and /var/log/nginx/rondo-security.log on srv1.rondo.'
    account('rondo-sync','/srv/rondo-sync',['/usr/local/bin/node','-e',SEND],
            json.dumps(dict(to=to,text=body)))

def save(state):
    tmp = STATE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)

def main():
    init = sys.argv[1:] == ['--init']
    if init and STATE.exists():
        raise RuntimeError('Already armed')
    state = {} if init else json.loads(STATE.read_text())
    try:
        counts,state['cursor'] = read_log(LOG,state.get('cursor'))
    except OSError:
        if init:
            raise
        counts = {'nginx monitor failure':1}
    try:
        items = snapshot()
    except Exception:
        if init:
            raise
        items = None
        counts['WordPress monitor failure'] = 1
    now = int(time.time())
    alerts = update(state,items,counts,now)
    save(state)
    if alerts:
        deliver(alerts)
        for k in alerts:
            state['last'] = {key:t for key,t in state.get('last',{}).items() if now-t<900}
            state['last'][k] = now
            del state['pending'][k]
        save(state)
        print('Security digest accepted')

if __name__ == '__main__':
    main()
