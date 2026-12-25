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

    def test_blocked_audited_while_other_alerts_immediate(self):
        counts = {'sensitive_blocked':110,'sensitive_success':1,'wordpress_rejected':2,
                  'sync_rejected':1,'WordPress files changed':1}
        state = {}
        with patch('builtins.print') as journal:
            watch.audit(state,[],counts)
        journal.assert_any_call('RONDO-AUDIT sensitive_blocked 110',flush=True)
        other = {k:v for k,v in counts.items() if k!='sensitive_blocked'}
        self.assertEqual(watch.update(state,[],counts,3000),other)
        self.assertEqual(state['pending'],other)

    def test_migration_rotation_and_midnight(self):
        now = watch.datetime(2026,12,25,23,59,tzinfo=watch.LOCAL).timestamp()
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp)/'events.log'
            log.write_text('2026-12-24T23:59:00+01:00 demo.rondo.club sensitive_blocked\n'
                           '2026-12-25T10:00:00+01:00 rondo.svawc.nl sensitive_blocked\n')
            cursor = [log.stat().st_ino,log.stat().st_size]
            daily = {}
            counts,cursor = watch.read_log(log,cursor,daily,now,seed=True)
            self.assertEqual(counts,{})
            self.assertEqual(daily,{'2026-12-25':{'Production':1}})
            with log.open('a') as f:
                f.write('2026-12-25T23:59:59+01:00 demo.rondo.club sensitive_blocked\n')
            log.rename(str(log)+'.1')
            log.write_text('2026-12-26T00:00:01+01:00 sync.rondo.club sensitive_blocked\n')
            counts,cursor = watch.read_log(log,cursor,daily,now+90)
            self.assertEqual(counts,{'sensitive_blocked':2})
            self.assertFalse(watch.read_log(log,cursor,daily,now+120)[0])
            self.assertEqual(daily,{'2026-12-25':{'Production':1,'Demo':1},'2026-12-26':{'Sync':1}})

    @patch.object(watch,'heartbeat')
    @patch.object(watch,'check_files')
    @patch.object(watch,'snapshot',return_value=[])
    def test_daily_retry_and_priority(self,*unused):
        now = watch.datetime(2026,7,5,8,tzinfo=watch.LOCAL).timestamp()
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch,'STATE',Path(tmp)/'state'), \
                patch.object(watch,'LOG',Path(tmp)/'log'), patch.object(watch,'send') as mail, \
                patch.object(watch.time,'time',return_value=now-60) as clock, patch('builtins.print'):
            watch.LOG.write_text('2026-07-04T22:00:00+02:00 demo.rondo.club sensitive_blocked\n'*11+
                                 '2026-07-05T07:00:00+02:00 rondo.svawc.nl sensitive_blocked\n')
            watch.save({'cursor':[watch.LOG.stat().st_ino,0]})
            watch.main()
            mail.assert_not_called()
            with watch.LOG.open('a') as f:
                f.write('2026-07-05T07:59:59+02:00 demo.rondo.club sensitive_success\n')
            clock.return_value = now
            mail.side_effect = [None,RuntimeError]
            with self.assertRaises(RuntimeError):
                watch.main()
            self.assertEqual(mail.call_args_list[0].args[0],'[Rondo] Security alert')
            self.assertIn('sensitive_success (1)',mail.call_args_list[0].args[1])
            self.assertEqual(mail.call_args.args[0],'[Rondo] Daily security digest')
            self.assertIn('Demo (11)',mail.call_args.args[1])
            self.assertNotIn('Production',mail.call_args.args[1])
            mail.side_effect = None
            watch.main()
            self.assertEqual(mail.call_args_list[1],mail.call_args_list[2])
            watch.main()
            self.assertEqual(mail.call_count,3)
            self.assertEqual(json.loads(watch.STATE.read_text())['blocked_daily'],{'2026-07-05':{'Production':1}})
            clock.return_value += 86400
            watch.main()
            self.assertIn('Production (1)',mail.call_args.args[1])
            clock.return_value += 86400
            watch.main()
            self.assertEqual(mail.call_count,4)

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
