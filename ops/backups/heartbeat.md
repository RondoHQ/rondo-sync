# Off-server backup monitoring

The mini runs heartbeat.py independently of the backup pull. Install it at
`~/.local/lib/rondo-backup/heartbeat.py` and install club.rondo.backup-watch.plist
in `~/Library/LaunchAgents/`. Bootstrap the agent in the login session. It runs
on load and every 15 minutes. A successful check exits zero.

The GlitchTip monitor **Rondo Backup freshness** in the Sync project has a
one-hour heartbeat window and uptime email alerts. Store the private endpoint
path only in `~/.config/rondo-backup/heartbeat` with mode 0600. The destination
host is fixed in the script. It sends an empty POST with no backup details.

The agent requires a successful snapshot less than eight hours old, allowing
two hours of slack over the six-hour schedule. An in-progress job may use the
preceding success. Failure, unreadable status, a stale snapshot, a stopped
agent or an offline mini all stop heartbeats. GlitchTip detects the missing
heartbeat on its next check once the one-hour window expires.

To investigate, inspect the backup status.json and the two launch agents,
club.rondo.srv1-backup and club.rondo.backup-watch. Restore regular backups
before treating the alert as resolved.
