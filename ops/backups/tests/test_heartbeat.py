import runpy
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

recent = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'heartbeat.py'))['recent']


class BackupHeartbeatTest(unittest.TestCase):
    def test_requires_recent_success(self):
        now = datetime.now(timezone.utc)
        record = dict(snapshot_id='a'*64, state='success', last_success_at=now.isoformat())
        self.assertTrue(recent(record, now))
        self.assertTrue(recent(dict(record, state='running'), now+timedelta(hours=7)))
        self.assertFalse(recent(record, now+timedelta(hours=8)))
        self.assertFalse(recent(record, now-timedelta(seconds=1)))
        self.assertFalse(recent(dict(record, state='failure'), now))
        self.assertFalse(recent(dict(record, snapshot_id=''), now))
