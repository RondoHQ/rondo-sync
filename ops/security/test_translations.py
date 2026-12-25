import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import watch


class Translations(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        for name,value in [('BASELINE',base/'integrity.json'),('STATE',base/'state.json')]:
            p = patch.object(watch,name,value)
            p.start()
            self.addCleanup(p.stop)
        self.file = watch.LANG+'admin-nl_NL.l10n.php'
        self.header = 'wp-includes/version.php'
        self.before = [1001,0o100644,'a'*64]
        self.after = [1001,0o100644,'b'*64]
        self.old = {self.file:self.before,self.header:self.before}
        self.data = {**self.old,self.file:self.after}
        self.responses = [json.dumps({self.header:'7.2'}),
                          json.dumps({'core/7.2/admin-nl_NL.l10n.php':self.after[2]})]

    def test_only_exact_match_audited_without_mail(self):
        for mixed in (False,True):
            watch.BASELINE.write_text(json.dumps(self.old))
            data = dict(self.data)
            if mixed:
                data['wp-config.php'] = self.after
            counts = {}
            with patch.object(watch,'inventory',return_value=data), patch.object(
                    watch,'account',side_effect=self.responses), patch('builtins.print') as log:
                watch.check_files({},counts)
            log.assert_any_call('RONDO-AUDIT files_changed 1',flush=True)
            self.assertEqual(counts,{'WordPress files added':1} if mixed else {})
            self.assertEqual(json.loads(watch.BASELINE.read_text()),self.data)

    def test_untrusted_files_never_skipped(self):
        for value in ('link:/tmp/x',[1002,*self.after[1:]],[1001,0o100640,self.after[2]],
                      [1001,0o100644,'c'*64],None):
            data = {**self.data,self.file:value}
            if value is None:
                del data[self.file]
            with patch.object(watch,'account',side_effect=self.responses):
                self.assertIs(watch.accept_translations(self.old,data),self.old)
        for data in ({**self.data,self.header:self.after},
                     {**self.old,watch.LANG+'extra.php':self.after},
                     {**self.old,watch.LANG+'nl_NL.l10n.php':self.after}):
            with patch.object(watch,'account') as account:
                self.assertIs(watch.accept_translations(self.old,data),self.old)
                account.assert_not_called()

    def test_failed_download_still_alerts(self):
        watch.BASELINE.write_text(json.dumps(self.old))
        counts = {}
        with patch.object(watch,'inventory',return_value=self.data), patch.object(
                watch,'account',side_effect=[self.responses[0],TimeoutError()]):
            watch.check_files({},counts)
        self.assertEqual(counts,{'WordPress files changed':1})
        self.assertEqual(json.loads(watch.BASELINE.read_text()),self.old)

    def test_archive_uses_exact_member_and_package(self):
        name = 'two-factor-nl_NL.l10n.php'
        package = 'plugin/two-factor/0.17.0'
        payload = io.BytesIO()
        with zipfile.ZipFile(payload,'w') as archive:
            archive.writestr(name,b'test')
            archive.writestr('../'+name,b'other')
        with patch('http.client.HTTPSConnection') as conn, patch(
                'sys.stdin',io.StringIO(json.dumps({package:[name]}))), patch('builtins.print') as log:
            response = conn.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = payload.getvalue()
            exec(watch.PACKS,{})
        conn.assert_called_once_with('downloads.wordpress.org',timeout=4)
        conn.return_value.request.assert_called_once_with('GET','/translation/'+package+'/nl_NL.zip')
        self.assertEqual(json.loads(log.call_args.args[0]),{package+'/'+name:hashlib.sha256(b'test').hexdigest()})
