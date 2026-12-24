import runpy
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
restore = runpy.run_path(str(ROOT / 'restore_check.py'))
status = runpy.run_path(str(ROOT / 'heartbeat.py'))


class Recovery(unittest.TestCase):
    def test_no_false_success(self):
        now = datetime.now(timezone.utc)
        record = dict(state='success', finished=now.isoformat(), sqlite=11,
                      tables={'rondo_prod':25,'rondo_demo':15})
        fresh = status['restored']
        self.assertTrue(fresh(record, now))
        self.assertFalse(fresh(record, now + timedelta(days=32)))
        self.assertFalse(fresh(dict(record,state='failure'),now))
        self.assertFalse(fresh(dict(record,sqlite=0),now))
        self.assertFalse(fresh(dict(record,tables={}),now))

    def test_reject_stale_snapshot_before_restore(self):
        with patch('subprocess.run') as cmd:
            with self.assertRaisesRegex(ValueError,'backup age'):
                restore['verify'](ROOT,dict(snapshot_id='a'*64,last_success_at='2025-01-01T00:00:00+00:00'))
            cmd.assert_not_called()

    def test_disposable_database(self):
        with patch('subprocess.run') as cmd:
            cmd.return_value.stdout = b''
            with self.assertRaises(FileNotFoundError):
                restore['validate_mysql'](ROOT,restore['SITES'])
            args = cmd.call_args_list[0].args[0]
            self.assertEqual(args[args.index('--network')+1],'none')
            self.assertIn('--tmpfs',args)
            self.assertIn('rm',cmd.call_args_list[-2].args[0])
