import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import watch


class SecurityTests(unittest.TestCase):
    def test_inventory_and_cooldown(self):
        state = {}
        self.assertEqual(watch.update(state, ['administrator user 1'], {}, 3000), {})
        items = ['administrator user 1', 'administrator user 2', 'application password user 1 private']
        alerts = watch.update(state, items, {'sync_rejected':1}, 3060)
        self.assertEqual(alerts, {'New administrator user 2':1, 'New application password user 1':1, 'sync_rejected':1})
        state.update(pending={},last={'sync_rejected':3060})
        self.assertEqual(watch.update(state,items,{'sync_rejected':1},3120),{})
        self.assertEqual(watch.update(state,items,{},3960),{'sync_rejected':1})

    def test_burst(self):
        state = {}
        self.assertFalse(watch.update(state,[],{'sensitive_blocked':9},3000))
        self.assertFalse(watch.update(state,[],{'sensitive_blocked':1},3360))
        self.assertEqual(watch.update(state,[],{'sensitive_blocked':9},3420),{'sensitive_blocked':10})

    def test_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp)/'events.log'
            log.write_text('old sync_rejected\n')
            counts,cursor = watch.read_log(log,None)
            self.assertFalse(counts)
            with log.open('a') as f:
                f.write('date host wordpress_rejected\n')
            log.rename(str(log)+'.1')
            log.write_text('date host sensitive_success\n')
            counts,cursor = watch.read_log(log,cursor)
            self.assertEqual(counts,{'wordpress_rejected':1,'sensitive_success':1})
            self.assertFalse(watch.read_log(log,cursor)[0])

    def test_retry(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch,'snapshot',return_value=[]), \
                patch.object(watch,'STATE',Path(tmp)/'state'), patch.object(watch,'LOG',Path(tmp)/'log'), \
                patch.object(watch,'deliver') as mail:
            watch.LOG.write_text('now host sync_rejected\n')
            watch.save({'cursor':[watch.LOG.stat().st_ino,0]})
            mail.side_effect = RuntimeError
            with self.assertRaises(RuntimeError):
                watch.main()
            mail.side_effect = None
            watch.main()
            mail.assert_called_with({'sync_rejected':1})
            self.assertFalse(json.loads(watch.STATE.read_text())['pending'])
            watch.main()
            self.assertEqual(mail.call_count,2)


if __name__ == '__main__':
    unittest.main()
