import json
import sqlite3
import unittest
from contextlib import closing
from unittest.mock import patch

import audit_export
import audit_pull
import watch


class AuditTest(unittest.TestCase):
    def test_allowlist(self):
        row = dict(_UID='0',_SYSTEMD_UNIT='rondo-security.service',SYSLOG_IDENTIFIER='python3')
        row['MESSAGE'] = 'RONDO-AUDIT files_added 5'
        self.assertEqual(list(audit_export.events(row)),[('files_added',5,'')])
        for text in ['private', 'RONDO-AUDIT extra 2', 'RONDO-AUDIT check 1 private']:
            self.assertFalse(list(audit_export.events(dict(row,MESSAGE=text))))
        self.assertFalse(list(audit_export.events(dict(row,_UID='123'))))

    def test_no_credentials(self):
        with patch('builtins.print') as output:
            watch.audit({'items':['administrator user 5']},
                        ['application password user 2 private'],{'sensitive_blocked':1})
            self.assertNotIn('private',str(output.call_args_list))
            self.assertEqual(output.call_count,3)

    def test_stale_source_never_pings(self):
        with closing(sqlite3.connect(':memory:')) as db, patch.object(audit_pull.sqlite3, 'connect', return_value=db), patch.object(audit_pull.subprocess, 'check_output', return_value=b''), patch.object(audit_pull, 'ping') as ping:
            with self.assertRaises(RuntimeError):
                audit_pull.main()
            ping.assert_not_called()

    def test_same_user_password_changes_survive_overlap(self):
        now = 1800000000
        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE checkpoint(id INTEGER PRIMARY KEY, through INTEGER)')
            event = json.dumps([now*1000000,'app_password_removed',1,''])
            for offset in (0, 60, 120):
                audit_pull.ingest(db,[event,event],now+offset)
            self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0],2)
            with self.assertRaises(ValueError):
                audit_pull.ingest(db,[json.dumps([now*1000000,'app_password_removed',1,'occurrence 3'])],now)

    def test_retry_and_retention(self):
        now = 1800000000
        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE checkpoint(id INTEGER PRIMARY KEY, through INTEGER)')
            event = json.dumps([now*1000000,'admin_added',1,''])
            audit_pull.ingest(db,[event,event],now)
            self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0],1)
            with self.assertRaises(ValueError):
                audit_pull.ingest(db,[json.dumps([now*1000000,'check',1,'unexpected'])],now)
            audit_pull.ingest(db,[],now+91*86400)
            self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0],0)
