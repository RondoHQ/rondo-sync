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
3. Create /var/lib/rondo-security (root 0700). On first install only, run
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
alert, as do ten blocked attempts within five minutes across the sites.
The security log stores timestamp, host and category only. Check normal
access logs locally for details. Repeated alerts per category or account
are grouped for 15 minutes. Unsent counts survive a failed delivery and
retry on the next run. Check the systemd journal if mail delivery itself fails.
