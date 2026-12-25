"""Minute-by-minute Rondo security checks. Run from the systemd timer."""
import json
from datetime import datetime
from zoneinfo import ZoneInfo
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
const {to,text,subject}=JSON.parse(require('fs').readFileSync(0,'utf8'));
const mail=new Lettermint({sendingToken:process.env.LETTERMINT_API_TOKEN});
mail.emails.compose().from('Rondo Security <'+process.env.LETTERMINT_FROM_EMAIL+'>')
.to(to).subject(subject).text(text).send()
.then(r=>{if(!r?.message_id && !r?.id)process.exitCode=1})
.catch(()=>{process.exitCode=1});
'''

def account(user, cwd, command, stdin='', timeout=25):
    # No application or application-controlled environment is loaded as root.
    return subprocess.run(['/usr/sbin/runuser', '-u', user, '--', *command],
                          cwd=cwd, input=stdin, text=True, capture_output=True,
                          check=True, timeout=timeout).stdout

BASELINE = STATE.with_name('integrity.json')
HEARTBEAT = Path('/etc/rondo-security-heartbeat')
# Run as the site user. Never follow arbitrary symlinks or read site files as root.
SCAN = r'''
import hashlib, json, os, re, stat
from pathlib import Path
files = {}
theme = Path('wp-content/themes/rondo-club')
def failed(error):
    raise error
def scan(root, prefix):
    for directory, dirs, names in os.walk(root, onerror=failed):
        for name in dirs + names:
            path = Path(directory)/name
            relative = str(prefix/path.relative_to(root))
            if path.is_symlink():
                files[relative] = 'link:' + os.readlink(path)
            elif re.search(r'\.(?:php\d*|phtml|phar|pht|inc|htaccess|user\.ini)(?:$|\.)', name, re.I):
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                    info = os.fstat(f.fileno())
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError('Non-regular PHP file')
                    digest = hashlib.file_digest(f, 'sha256').hexdigest()
                    files[relative] = [info.st_uid, info.st_mode, digest]
scan(Path('.'),Path('.'))
if theme.is_symlink():
    target = theme.resolve(strict=True)
    if not target.is_relative_to(Path('/srv/rondo-prod/.rondo-releases/rondo-club')):
        raise ValueError('Unexpected release path')
    scan(target,theme)
if not {'wp-config.php','wp-settings.php','wp-content/mu-plugins/rondo-sync-service.php'} <= files.keys():
    raise ValueError('Incomplete WordPress inventory')
print(json.dumps(files))
'''

def inventory():
    return json.loads(account('rondo-prod','/srv/rondo-prod/public_html',
                              ['/usr/bin/python3','-I','-c',SCAN],timeout=85))

def differences(before, after):
    return {'added': sorted(after.keys()-before.keys()),
            'removed': sorted(before.keys()-after.keys()),
            'changed': sorted(k for k in before.keys() & after.keys() if before[k]!=after[k])}

THEME = 'wp-content/themes/rondo-club'
RELEASES = '/srv/rondo-prod/.rondo-releases/rondo-club'
SIGNERS = Path('/etc/rondo-security-signers')
MU = {'wp-content/mu-plugins/rondo-'+part+'.php' for part in
      ('00-release','error-monitoring','admin-two-factor','sync-origin','sync-service')}
LINK = re.compile('link:'+re.escape(RELEASES)+r'/([0-9a-f]{40}-(\d{8}T\d{6})-[A-Za-z0-9]{6})/rondo-club')


def scope(key):
    # Runtime secrets and their links do not come from the release archive.
    if key in MU:
        return 'mu/'+key.split('/')[-1]
    if key.startswith(THEME+'/'):
        path = key[len(THEME)+1:]
        if path.split('/')[0] not in ('certs','.env'):
            return 'theme/'+path
    return None


def receipt(release, files, owner):
    import hashlib
    entries = {}
    for key,value in files.items():
        name = scope(key)
        if name:
            if not isinstance(value,list) or value[0] != owner or value[1] & ~0o777 != 0o100000:
                raise ValueError('Unexpected file type, mode or owner')
            entries[name] = [value[1] & 0o777, value[2]]
    content = json.dumps(entries,sort_keys=True,separators=(',',':')).encode()
    return release+'\n'+hashlib.sha256(content).hexdigest()+'\n'


def signature(release):
    # Read untrusted paths as the site account. Bound the size and reject links.
    code = """import os,stat,sys
fd=os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
if not stat.S_ISREG(os.fstat(fd).st_mode) or os.fstat(fd).st_size > 2048:
    sys.exit(1)
sys.stdout.buffer.write(os.read(fd,2048))"""
    return account('rondo-prod',RELEASES,['/usr/bin/python3','-I','-c',code,release+'.sig'])


def verify(message, sig):
    import tempfile
    with tempfile.NamedTemporaryFile() as f:
        f.write(sig.encode())
        f.flush()
        result = subprocess.run(['/usr/bin/ssh-keygen','-Y','verify','-f',str(SIGNERS),
                                 '-I','club-ci','-n','rondo-prod-release-v1','-s',f.name],
                                input=message,text=True,capture_output=True,timeout=5)
        return result.returncode == 0


def accept_release(old, data):
    import calendar
    new = LINK.fullmatch(str(data.get(THEME,'')))
    prev = LINK.fullmatch(str(old.get(THEME,'')))
    if not new or not prev or new[2] <= prev[2]:
        return old
    try:
        age = time.time()-calendar.timegm(time.strptime(new[2],'%Y%m%dT%H%M%S'))
        if not -60 <= age < 1800:
            return old
        message = receipt(new[1],data,old[THEME+'/functions.php'][0])
        # The link may switch during a scan. Wait briefly for the health checks.
        for attempt in range(7):
            try:
                sig = signature(new[1])
                break
            except subprocess.CalledProcessError:
                if attempt == 6 or age > 240:
                    raise
                time.sleep(5)
        if not verify(message,sig):
            return old
    except (OSError,ValueError,KeyError,subprocess.SubprocessError):
        return old
    # Merge authenticated files only. Concurrent changes elsewhere must still alert.
    merged = {k:v for k,v in old.items() if not scope(k)}
    merged.update({k:v for k,v in data.items() if k == THEME or scope(k)})
    return merged


LANG = 'wp-content/languages/'
CORE_NL = {prefix+'nl_NL.l10n.php' for prefix in ('','admin-','admin-network-','continents-cities-')}

# Read only version headers as the site account. Never execute site code to
# choose a package. PHP headers must still match the integrity baseline.
HEADERS = r'''
import hashlib, json, os, re, sys
versions = {}
for path, digest in json.load(sys.stdin).items():
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            raw = f.read(2_000_001)
        if len(raw)>2_000_000 or (digest and hashlib.sha256(raw).hexdigest()!=digest):
            continue
        pattern = rb"^\$wp_version\s*=\s*'([0-9.]+)';" if path=='wp-includes/version.php' else rb"^[ \t*]*Version:[ \t]*([0-9.]+)\s*$"
        match = re.search(pattern,raw[:8192],re.M)
        if match:
            versions[path] = match[1].decode('ascii')
    except OSError:
        pass
print(json.dumps(versions))
'''

# Separate unprivileged process, fixed HTTPS origin, no redirects or extraction.
PACKS = r'''
import hashlib, http.client, io, json, sys, zipfile
verified = {}
limit = 8*1024*1024
for package, names in json.load(sys.stdin).items():
    conn = http.client.HTTPSConnection('downloads.wordpress.org',timeout=4)
    try:
        conn.request('GET','/translation/'+package+'/nl_NL.zip')
        response = conn.getresponse()
        if response.status!=200:
            continue
        raw = response.read(limit+1)
        if len(raw)>limit:
            continue
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            members = archive.namelist()
            for name in names:
                if members.count(name)==1 and archive.getinfo(name).file_size<=limit:
                    verified[package+"/"+name] = hashlib.sha256(archive.read(name)).hexdigest()
    except Exception:
        continue
    finally:
        conn.close()
print(json.dumps(verified))
'''


def translation_source(name):
    if name in CORE_NL:
        return 'core','wp-includes/version.php'
    match = re.fullmatch(r'(plugins|themes)/([a-z0-9-]+)-nl_NL\.l10n\.php', name)
    if not match:
        return None
    folder,slug = match.groups()
    header = 'style.css' if folder=='themes' else ('plugin.php' if slug=='magic-login' else slug+'.php')
    return folder[:-1]+'/'+slug, 'wp-content/'+folder+'/'+slug+'/'+header


def accept_translations(old,data):
    candidates = {}
    headers = {}
    for key,prior in old.items():
        current = data.get(key)
        if not key.startswith(LANG) or prior==current or not isinstance(current,list):
            continue
        if not isinstance(prior,list) or prior[:2]!=current[:2] or current[1] not in (0o100644,0o100640):
            continue
        source = translation_source(key[len(LANG):])
        if not source:
            continue
        package,header = source
        if header.endswith('.php'):
            reference = old.get(header)
            if not isinstance(reference,list) or reference!=data.get(header):
                continue
            headers[header] = reference[2]
        else:
            headers[header] = None
        candidates[key] = (package,header)
    if not candidates or len(candidates)>24:
        return old
    try:
        versions = json.loads(account('rondo-prod','/srv/rondo-prod/public_html',
            ['/usr/bin/python3','-I','-c',HEADERS],json.dumps(headers),timeout=3))
        requests = {}
        selected = {}
        for key,(package,header) in candidates.items():
            version = versions.get(header,'')
            if re.fullmatch(r'[0-9]+(?:\.[0-9]+){1,3}',version):
                name = Path(key).name
                requests.setdefault(package+'/'+version,[]).append(name)
                selected[key] = package+'/'+version+'/'+name
        if not requests:
            return old
        hashes = json.loads(account('nobody','/',['/usr/bin/python3','-I','-c',PACKS],
                                    json.dumps(requests),timeout=10))
        accepted = {k:data[k] for k,name in selected.items() if hashes.get(name)==data[k][2]}
    except (OSError,ValueError,TypeError,AttributeError,subprocess.SubprocessError):
        return old
    if not accepted:
        return old
    for key,entry in accepted.items():
        print('Verified WordPress translation', key, versions[candidates[key][1]], entry[2], flush=True)
    return {**old,**accepted}


def compare_release(old,data):
    merged = accept_release(old,data)
    if merged is not old:
        print('Verified production deployment', LINK.fullmatch(data[THEME])[1],flush=True)
    merged = accept_translations(merged,data)
    if merged is not old:
        changes = differences(old,merged)
        for key,paths in changes.items():
            if paths:
                print(f'RONDO-AUDIT files_{key} {len(paths)}',flush=True)
        tmp = BASELINE.with_suffix('.tmp')
        tmp.write_text(json.dumps(merged))
        tmp.replace(BASELINE)
    return differences(merged,data)

def check_files(state,counts):
    data = inventory()
    diff = compare_release(json.loads(BASELINE.read_text()),data)
    report = STATE.with_name('changes.json')
    import hashlib
    changed = {k:data[k] for k in diff['added']+diff['changed']}
    signature = hashlib.sha256(json.dumps([diff,changed],sort_keys=True).encode()).hexdigest()
    if signature != state.get('changes'):
        tmp = report.with_suffix('.tmp')
        tmp.write_text(json.dumps(diff,indent=2))
        tmp.replace(report)
        for key,paths in diff.items():
            if paths:
                counts['WordPress files '+key] = len(paths)
        state['changes'] = signature
    state['last_scan'] = int(time.time())

def heartbeat():
    import http.client
    endpoint = HEARTBEAT.read_text().strip()
    if not re.fullmatch(r'/api/0/organizations/[\w-]+/heartbeat_check/[a-f0-9-]{36}/',endpoint):
        raise ValueError('Invalid heartbeat configuration')
    conn = http.client.HTTPSConnection('errors.rondo.club', timeout=7)
    try:
        conn.request('POST',endpoint,body=b'')
        response = conn.getresponse()
        result = json.load(response)
        if response.status not in (200,201) or not (result.get('isUp') or result.get('is_up')):
            raise RuntimeError('GlitchTip did not acknowledge the heartbeat')
    finally:
        conn.close()

def snapshot():
    data = json.loads(account('rondo-prod', '/srv/rondo-prod/public_html',
                      ['/usr/local/bin/wp','--skip-plugins','--skip-themes','eval',WP]))
    if not isinstance(data, list) or not all(re.fullmatch(
            r'administrator user \d+|application password user \d+ [a-fA-F0-9-]{36}', x)
            for x in data):
        raise ValueError('Invalid WordPress inventory')
    return sorted(data)

LOCAL = ZoneInfo('Europe/Amsterdam')
SITES = {'rondo.svawc.nl':'Production', 'demo.rondo.club':'Demo', 'sync.rondo.club':'Sync'}


def record_blocked(daily, fields, now, today_only=False):
    today = datetime.fromtimestamp(now,LOCAL).date()
    try:
        day = datetime.fromisoformat(fields[0]).astimezone(LOCAL).date()
    except ValueError:
        day = today
    if today_only and day != today:
        return
    site = SITES.get(fields[1] if len(fields)==3 else '', 'Other')
    totals = daily.setdefault(day.isoformat(),{})
    totals[site] = totals.get(site,0)+1


def read_log(log, cursor, daily=None, now=None, seed=False):
    counts = {}
    with log.open('rb') as current:
        inode = os.fstat(current.fileno()).st_ino
        def consume(stream, offset):
            if os.fstat(stream.fileno()).st_size >= offset:
                stream.seek(offset)
            for line in stream:
                fields = line.decode('ascii','replace').split()
                event = fields[-1] if fields else ''
                if daily is not None and event=='sensitive_blocked':
                    record_blocked(daily,fields,now)
                if event in EVENTS:
                    counts[event] = counts.get(event,0) + 1
        # On migration, count today's previously audited lines only for the digest.
        if seed and cursor and cursor[0]==inode and cursor[1]<=os.fstat(current.fileno()).st_size:
            while current.tell()<cursor[1]:
                line = current.readline()
                if not line:
                    break
                fields = line.decode('ascii','replace').split()
                if fields and fields[-1]=='sensitive_blocked':
                    record_blocked(daily,fields,now,today_only=True)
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
    # Audit already ran. Only the daily queue owns blocked requests.
    counts.pop('sensitive_blocked',None)
    pending = state.setdefault('pending',{})
    state.pop('bursts',None)
    pending.pop('sensitive_blocked',None)
    for event,n in counts.items():
        pending[event] = pending.get(event,0)+n
    return {k:v for k,v in pending.items() if now-state.get('last',{}).get(k,0)>=900}

def send(subject,body):
    to = RECIPIENT.read_text().strip()
    if not re.fullmatch(r'[\w.+-]+@[\w.-]+',to):
        raise ValueError('Invalid alert recipient')
    account('rondo-sync','/srv/rondo-sync',['/usr/local/bin/node','-e',SEND],
            json.dumps(dict(to=to,text=body,subject=subject)))

def deliver(alerts):
    body = 'Rondo production security monitor\n'+time.strftime('%Y-%m-%d %H:%M %Z')+'\n'
    body += '\n'.join(f'{k} ({v})' for k,v in sorted(alerts.items()))
    body += '\nReview /var/lib/rondo-security/changes.json and /var/log/nginx/rondo-security.log on srv1.rondo.'
    send('[Rondo] Security alert',body)


def digest(state,now):
    local = datetime.fromtimestamp(now,LOCAL)
    today = local.date().isoformat()
    daily = state.get('blocked_daily',{})
    days = sorted(day for day in daily if day<today)
    if local.hour<8 or not days or state.get('digest_sent')==today:
        return
    lines = ['Blocked requests for sensitive files (Europe/Amsterdam)']
    for day in days:
        totals = daily[day]
        lines.extend(['',f'{day} — {sum(totals.values())} blocked requests'])
        lines.extend(f'{site} ({count})' for site,count in sorted(totals.items()))
    lines.extend(['','See /var/log/nginx/rondo-security.log on srv1.rondo for details.'])
    send('[Rondo] Daily security digest', '\n'.join(lines))
    for day in days:
        del daily[day]
    state['digest_sent'] = today
    save(state)
    print('Blocked request digest accepted')


def save(state):
    tmp = STATE.with_suffix('.tmp')
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)

def audit(state, items, counts):
    """Emit category counts before email aggregation, including removed credentials."""
    if items is not None:
        before = set(state.get('items',items))
        for action, changes in [('added',set(items)-before),('removed',before-set(items))]:
            for entry in changes:
                parts = entry.split()
                label = 'admin' if parts[0]=='administrator' else 'app_password'
                print(f'RONDO-AUDIT {label}_{action} {int(parts[-1] if label=="admin" else parts[-2])}',flush=True)
    for name,value in counts.items():
        key = name.lower().replace('wordpress files ','files_').replace(' monitor failure','_failure')
        if key in EVENTS or key in ('files_added','files_changed','files_removed',
                                    'wordpress_failure','nginx_failure','integrity_failure'):
            print(f'RONDO-AUDIT {key} {int(value)}',flush=True)


def main():
    if sys.argv[1:] == ['--baseline']:
        data = inventory()
        tmp = BASELINE.with_suffix('.tmp')
        tmp.write_text(json.dumps(data))
        tmp.replace(BASELINE)
        print('Baseline files:',len(data))
        return
    init = sys.argv[1:] == ['--init']
    if init and STATE.exists():
        raise RuntimeError('Already armed')
    state = {} if init else json.loads(STATE.read_text())
    now = int(time.time())
    daily = {day:dict(totals) for day,totals in state.get('blocked_daily',{}).items()}
    try:
        counts,state['cursor'] = read_log(LOG,state.get('cursor'),daily,now,
                                          seed='blocked_daily' not in state)
        state['blocked_daily'] = daily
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
    if now-state.get('last_scan',0) >= 285:
        try:
            check_files(state,counts)
        except Exception:
            counts['integrity monitor failure'] = 1
            print('Integrity scan failed',file=sys.stderr)
    healthy = not any(k.endswith('monitor failure') for k in counts)
    audit(state,items,counts)
    alerts = update(state,items,counts,now)
    save(state)
    if alerts:
        deliver(alerts)
        for k in alerts:
            state['last'] = {key:t for key,t in state.get('last',{}).items() if now-t<900}
            state['last'][k] = now
            del state['pending'][k]
        save(state)
        print('Immediate security alert accepted')
    digest(state,now)
    if healthy:
        heartbeat()
        print('RONDO-AUDIT check 1',flush=True)

if __name__ == '__main__':
    main()
