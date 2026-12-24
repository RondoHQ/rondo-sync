# Monthly recovery verification

Install restore_check.py and heartbeat.py into the existing private mini backup
scripts directory. Load club.rondo.restore-check.plist in the same user session as
the backup watcher. The agent checks at login and daily at 03:15 local time.
After one success it skips the rest of the month. Failures retry at the next run.

The latest completed snapshot must be less than eight hours old. Restic verifies
its restore in a private temporary directory. The checker verifies the export
digest, SQLite integrity and SQL digests. Both WordPress dumps are imported
inside a disposable MySQL 8.4 container using the mini's colima-dev context.
The container has no network or host mounts and uses a memory-backed data
directory. The image must already exist locally. The check compares table counts
and both WordPress site URLs. No application is started. Allow the scheduled
job to exit normally so the temporary files and container are removed.

The report is restore-check.json beside the backup status file. It holds
timestamps, snapshot prefix, database counts and outcome. The 15-minute backup
watcher sends a separate heartbeat to **Rondo restore verification** only after
a successful restore less than 32 days old. Its endpoint path belongs in
~/.config/rondo-backup/restore-heartbeat, mode 0600. A failed check suppresses
this heartbeat while leaving the ordinary backup heartbeat independent. The
monitor uses a one-hour window. Investigate launchd state, available disk
space, Colima and the encrypted repository before retrying.
