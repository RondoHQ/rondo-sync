import hashlib
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import watch


class VerifiedDeployment(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.key = self.root / 'key'
        subprocess.run(['ssh-keygen','-q','-t','ed25519','-N','','-f',str(self.key)],check=True)
        allowed = self.root / 'allowed'
        allowed.write_text('club-ci '+self.key.with_suffix('.pub').read_text())
        self.patch('SIGNERS', allowed)
        self.patch('STATE',self.root/'state.json')
        self.patch('BASELINE', self.root / 'baseline')
        def release(offset):
            stamp = time.strftime('%Y%m%dT%H%M%S',time.gmtime(time.time()+offset))
            return 'a'*40+'-'+stamp+'-A0bCde'
        self.release = release(0)
        link = 'link:'+watch.RELEASES+'/'
        self.theme = watch.THEME+'/functions.php'
        self.file = [1001,0o100644,hashlib.sha256(b'new').hexdigest()]
        self.old = {watch.THEME:link+release(-900)+'/rondo-club',
                    self.theme:[1001,0o100644,hashlib.sha256(b'old').hexdigest()]}
        self.data = {watch.THEME:link+self.release+'/rondo-club',self.theme:self.file}
        self.data.update({name:[1001,0o100640,self.file[2]] for name in watch.MU})
        msg = watch.receipt(self.release,self.data,1001)
        sig = subprocess.run(['ssh-keygen','-Y','sign','-f',str(self.key),'-n','rondo-prod-release-v1'],
                             input=msg,check=True,text=True,capture_output=True).stdout
        self.patch('signature',lambda _:sig)

    def patch(self,name,value):
        patcher = patch.object(watch,name,value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_release_audited_without_email(self):
        watch.BASELINE.write_text(watch.json.dumps(self.old))
        self.patch('inventory',lambda:self.data)
        counts = {}
        with patch('builtins.print') as log:
            watch.check_files({},counts)
        self.assertIn('RONDO-AUDIT files_changed',str(log.call_args_list))
        self.assertEqual(counts,{})
        self.assertEqual(watch.json.loads(watch.BASELINE.read_text()),self.data)

    def test_simultaneous_unrelated_change_still_alerts(self):
        for path in ['wp-config.php','wp-content/uploads/drop.php','wp-content/mu-plugins/other.php',
                     watch.THEME+'/certs',watch.THEME+'/.env']:
            with patch('builtins.print'):
                diff = watch.compare_release(self.old,{**self.data,path:self.file})
            self.assertEqual(diff['added'],[path])
            self.assertNotIn(path,watch.json.loads(watch.BASELINE.read_text()))

    def test_tampering_and_replay_not_accepted(self):
        for name,value in [(self.theme,[1001,0o100644,'b'*64]),(self.theme,[1001,0o100666,'a'*64]),
                           (self.theme,[0,*self.file[1:]]),(self.theme,'link:/tmp'),
                           (next(iter(watch.MU)),self.file),(watch.THEME+'/new.php',self.file)]:
            self.assertIs(watch.accept_release(self.old,{**self.data,name:value}),self.old)
        self.assertIs(watch.accept_release(self.data,self.old),self.data)
        self.assertIs(watch.accept_release(self.data,self.data),self.data)
        self.patch('signature',lambda _:'invalid')
        self.assertIs(watch.accept_release(self.old,self.data),self.old)

    def test_unknown_release_alerts(self):
        self.patch('signature',lambda _:'')
        self.patch('inventory',lambda:self.data)
        watch.BASELINE.write_text(watch.json.dumps(self.old))
        counts = {}
        watch.check_files({},counts)
        self.assertGreater(counts['WordPress files changed'],0)
        self.assertEqual(watch.json.loads(watch.BASELINE.read_text()),self.old)
