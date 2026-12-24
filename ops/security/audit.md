# External security event collection

The primary security timer runs watch.py each minute. It prints only event
categories and numbers for the collector, including denied integration requests,
blocked sensitive paths, administrator and application-password changes, integrity
counts and successful checks. Account events use the WordPress user ID. No
credential UUIDs, HTTP parameters or request bodies are exported. When several
application passwords change for one user in the same microsecond, the collector
numbers repeated entries locally so overlapping pulls preserve the original count.

On srv1 the dedicated rondo-audit account uses a root-owned SSH authorized_keys
file with a single yolo1 source restriction, restrict and a forced command running
/usr/bin/python3 -I /usr/local/libexec/rondo-audit-export.py. The installed copy
of audit_export.py and its parent directories are root owned. The account has
systemd-journal group access and no sudo privileges. The exporter reads only
SSH and security-monitor units, allowing specific event formats from root.
SSH records contain the login result, system account category and source IP.
The collector's own successful login is excluded.

On yolo1 the systemd service runs audit_pull.py as a separate local account
without an interactive login, using its own SSH identity and pinned host key
under /var/lib/rondo-audit (0700). The private key stays on yolo1. The source
server cannot use this channel to edit the collector database. The archive is
ordinary SQLite on a separate host, not immutable storage.

The timer runs every minute. It starts with the latest hour of available events
and then overlaps reads by two minutes. It deduplicates events and catches up
from the journal for up to seven days. The retention window is 90 days from
receipt. Inspect the event counts locally on yolo1 with:

```sql
SELECT event, count(*), datetime(max(stamp)/1000000,'unixepoch')
FROM events GROUP BY event;
```

The GlitchTip monitor **Rondo audit collection** has a 15-minute window.
Keep its endpoint path in the private heartbeat file in the same directory.
Only a successful collection with a source check at most six minutes old
sends the heartbeat. GlitchTip and this collector share the yolo1 host.
