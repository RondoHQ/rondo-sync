# Rondo host protection

The host runs a root-owned copy of this monitor independently of the web apps.
Review changes before installing. Never run the Sync working tree as root.
Run tests with `python3 -m unittest discover -s ops/security`.

## nginx and WordPress

* Append wordpress-deny.conf once to /etc/nginx/snippets/rondo-wordpress-protection.conf.
  Keep this include before static and PHP regex locations on production and demo.
  Preserve the other restrictions in the shared snippet.
* Install rondo-security.conf under /etc/nginx/conf.d. Alongside each existing HTTPS
  and internal access log for prod, demo and sync add
  `access_log /var/log/nginx/rondo-security.log rondo_security if=$rondo_event;`.
  Keep the two sets of sensitive filename patterns aligned. Test with `nginx -t`
  before reloading. The security log uses the host nginx rotation with delaycompress.
* Each wp-config.php belongs to the corresponding PHP-FPM user, mode 0600,
  no extended ACL. Set DISALLOW_FILE_EDIT to true before loading wp-settings.php.
  Check permissions after restores. Keep all backup copies outside the site roots.

## Monitor installation

1. Install watch.py as /usr/local/libexec/rondo-security.py (root 0600) and
   the service and timer under /etc/systemd/system (root 0644). Reload systemd.
2. Put one verified operator address in /etc/rondo-security-recipient (root 0600).
   The production admin address was used at setup. Changes to the WordPress
   setting do not automatically redirect alerts.
3. Configure the heartbeat as described below. Create /var/lib/rondo-security (root 0700). After verifying the installed code, run the baseline command below. On first install only, run
   `umask 077; python3 -I /usr/local/libexec/rondo-security.py --init` to
   baseline the current production accounts and start at the log's end.
   Preserve state.json on updates.
4. Start rondo-security.service once and enable --now rondo-security.timer.
   Check the unit result and journal. The monitor runs WP CLI as rondo-prod
   and uses the existing Lettermint SDK and environment as rondo-sync.

The minute timer detects new production administrator IDs and application
password UUIDs present at the next sample. Changes reversed inside a minute
can be missed. Rejected Sync route requests and rejected production Basic
auth requests are recorded separately. Sensitive 2xx responses trigger an
immediate alert. Blocked requests for sensitive files are audited every minute
and queued separately by site and Amsterdam calendar date. At 08:00 Europe/Amsterdam
the first available run emails one digest covering completed days with activity.
Empty days do not generate mail. Failed deliveries retain the queue for retry.
On migration the monitor includes already audited blocks from the current day
up to the saved cursor in the current log without auditing them again.
The security log stores timestamp, host and category only. Check normal
access logs locally for details. Repeated immediate alerts per category or account
are grouped for 15 minutes. Unsent counts survive a failed delivery and
retry on the next run. Check the systemd journal if mail delivery itself fails.

## Integrity and external heartbeat

Provision a Heartbeat monitor in GlitchTip on yolo1 for the rondo-sync project,
interval 300 seconds, one missed window, with project uptime email notifications.
Install only its endpoint path under /etc/rondo-security-heartbeat (root 0600).
Never commit it. The host is fixed to errors.rondo.club. A successful minute run
posts a heartbeat after the account inventory, nginx log check, any due file scan
and any queued alert delivery. GlitchTip checks on its own schedule, so detection
can take another interval. The existing website and Sync health checks are separate.

Run the following as root after checking core checksums, plugin sources, and the
release. This replaces the reference, so review every difference before doing so.

```sh
umask 077
python3 -I /usr/local/libexec/rondo-security.py --baseline
```

Every five minutes the scanner runs as rondo-prod with Python 3.11+ and records
SHA-256, owner and mode for PHP-like files and .htaccess/.user.ini under production
including uploads. It records link targets and follows only the active Club release
under the designated release tree. Read /var/lib/rondo-security/changes.json for
paths. Only counts are emailed.
After a new baseline, allow the next scan to clear the difference report.

## Verified WordPress translations

The monitor checks changed, previously baselined Dutch WordPress core, plugin
and theme PHP translations under wp-content/languages. It reads version
headers as rondo-prod without loading WordPress. Core and plugin PHP headers
must match the baseline. Themes use the version in style.css. The download
helper runs as nobody and needs HTTPS access to downloads.wordpress.org.
It reads the official ZIP in memory and compares SHA-256 for the exact member
in the package for that version. It never installs or executes downloaded files.

Only exact matches with unchanged owner and mode (0644 or 0640) advance
the baseline. The journal records the path, version and digest, and the
standard RONDO-AUDIT files_changed count goes to the audit collector.
New files, removals, symlinks, permission changes, unsupported packages,
unavailable downloads and mismatches follow the normal alert path.
A package may be regenerated upstream with different bytes. Never accept a
mismatch on the strength of the translation revision date alone.

## Verified Club releases

Pin the verified production CI public key in /etc/rondo-security-signers
(root owned, mode 0600). Update the pin when rotating the deployment key.

```text
club-ci namespaces="rondo-prod-release-v1" ssh-ed25519 <public-key-base64>
```

CI signs the release ID and inventory digest after health checks. The monitor
checks the adjacent <release-id>.sig against the live tracked theme files and
the managed MU plugins, including modes and expected owner. It accepts only
a newer release less than 30 minutes old, allowing one minute of clock skew.
It waits up to 30 seconds for a fresh deployment to finish signing.

Verified changes update only that part of the baseline and retain file counts
in the audit log without sending email. Runtime secrets, certificates and other
WordPress paths still alert independently. Missing or invalid signatures,
rollbacks and mismatched releases follow the normal alert process.

## Sync service identity

The roleless rondo-sync account is bound to the application password UUID and
source IP configured in production. Keep the application password exclusively in
Sync's private environment. Both Sync MU plugins ship from rondo-club.
After updates, run this from the WordPress root as the site user, piping in
verify-sync.php. It requires sample records, including an open todo, and never
invokes a write handler.

```sh
wp --exec='define("REST_REQUEST",true);$_SERVER["REQUEST_URI"]="/wp-json/rondo/v1/people/filtered";' eval-file - < /path/to/verify-sync.php
```

This checks access to registered write handlers. Separately verify live reads and
scheduled job outcomes. It cannot verify that absent or retired routes exist.

## Demo administrator email codes

The demo showcase blocks outbound mail. Its administrator uses the WordPress
Two Factor plugin and the Club admin two-factor MU plugin. Only the email code
hook uses the local socket. The recipient must match the single operator in
/etc/rondo-security-recipient. Review this pin before changing administrators.
The service uses the existing Sync Lettermint sender. Demo receives no mail key.

Install demo-code.cjs as /usr/local/libexec/rondo-demo-code.cjs and the
rondo-demo-code.socket and rondo-demo-code@.service units in /etc/systemd/system
as root, mode 0644. Run systemctl daemon-reload and systemctl enable --now
rondo-demo-code.socket before enabling the MU plugin. Check the socket and
provider on restore. Ordinary showcase messages must remain blocked.
