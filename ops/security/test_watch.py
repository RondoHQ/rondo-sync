import json
import subprocess
import sys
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

    @unittest.skipUnless(sys.version_info >= (3,11), 'Production scanner requires Python 3.11')
    def test_scanner(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ['wp-config.php','wp-settings.php','wp-content/mu-plugins/rondo-sync-service.php',
                         'wp-content/uploads/unexpected.PHP','wp-content/uploads/image.jpg']:
                path = root/name
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_bytes(b'fixture')
            (root/'link').symlink_to(root/'wp-content',target_is_directory=True)
            def scan():
                return json.loads(subprocess.check_output([sys.executable,'-I','-c',watch.SCAN],cwd=tmp))
            before = scan()
            self.assertIn('wp-content/uploads/unexpected.PHP',before)
            self.assertNotIn('wp-content/uploads/image.jpg',before)
            self.assertFalse(any(k.startswith('link/') for k in before))
            (root/'wp-config.php').chmod(0o600)
            (root/'wp-settings.php').write_bytes(b'changed')
            (root/'wp-content/uploads/unexpected.PHP').unlink()
            (root/'wp-content/uploads/new.phtml').write_bytes(b'new')
            diff = watch.differences(before,scan())
            self.assertEqual(diff['added'],['wp-content/uploads/new.phtml'])
            self.assertEqual(diff['removed'],['wp-content/uploads/unexpected.PHP'])
            self.assertIn('wp-settings.php',diff['changed'])

    def test_diff(self):
        self.assertEqual(watch.differences({'old':1,'same':2,'edit':1},{'new':1,'same':2,'edit':3}),
                         {'added':['new'],'removed':['old'],'changed':['edit']})

    @patch.object(watch,'heartbeat')
    @patch.object(watch,'check_files')
    def test_retry(self,scan,beat):
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch,'snapshot',return_value=[]), \
                patch.object(watch,'STATE',Path(tmp)/'state'), patch.object(watch,'LOG',Path(tmp)/'log'), \
                patch.object(watch,'deliver') as mail:
            watch.LOG.write_text('now host sync_rejected\n')
            watch.save({'cursor':[watch.LOG.stat().st_ino,0]})
            mail.side_effect = RuntimeError
            with self.assertRaises(RuntimeError):
                watch.main()
            beat.assert_not_called()
            mail.side_effect = None
            with patch('builtins.print'):
                watch.main()
            mail.assert_called_with({'sync_rejected':1})
            self.assertFalse(json.loads(watch.STATE.read_text())['pending'])
            watch.main()
            self.assertEqual(mail.call_count,2)
            self.assertEqual(beat.call_count,2)
            scan.side_effect = OSError
            with patch('builtins.print'):
                watch.main()
            self.assertEqual(beat.call_count,2)


if __name__ == '__main__':
    unittest.main()
