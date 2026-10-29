"""Local release transport and extraction regressions; no Docker or network."""
import base64
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name('build-release.py')


def module():
    if not SCRIPT.exists():
        raise AssertionError('Release packager has not been implemented')
    spec = importlib.util.spec_from_file_location('voice_build_release', SCRIPT)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


class BuildReleaseTests(unittest.TestCase):
    def fixture(self, root):
        build = root / 'build'
        (build / '_app').mkdir(parents=True)
        (build / 'index.html').write_text('<html>voice</html>')
        (build / '_app/app.js').write_bytes(b'console.log("voice");')
        (build / '_app/app.js.map').write_bytes(b'private source map')
        (build / 'pyodide').mkdir()
        (build / 'pyodide/local.whl').write_bytes(b'local compilation only')
        return build

    def test_reproducible_archive_excludes_local_pyodide_and_maps(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = self.fixture(root)
            one = tool.package_build(build, root / 'one', chunk_bytes=96)
            for path in build.rglob('*'):
                os.utime(path, (17, 99))
            two = tool.package_build(build, root / 'two', chunk_bytes=96)
            archive = root / 'one' / one['archive']['name']
            self.assertEqual(archive.read_bytes(), (root / 'two' / two['archive']['name']).read_bytes())
            with tarfile.open(archive, 'r:gz') as stream:
                self.assertEqual(stream.getnames(), ['_app/app.js', 'frontend-sha256.json', 'index.html'])
                manifest = json.load(stream.extractfile('frontend-sha256.json'))
                self.assertEqual(set(manifest), {'_app/app.js', 'index.html'})
                self.assertEqual(manifest['index.html'], hashlib.sha256(b'<html>voice</html>').hexdigest())
            self.assertEqual(one['archive']['sha256'], hashlib.sha256(archive.read_bytes()).hexdigest())

    def test_chunks_are_bounded_unique_and_verified_before_reassembly(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = self.fixture(root)
            (build / 'noise.bin').write_bytes(os.urandom(2048))
            manifest = tool.package_build(build, root / 'out', chunk_bytes=96)
            chunks = manifest['chunks']
            self.assertGreater(len(chunks), 1)
            self.assertEqual(len({part['name'] for part in chunks}), len(chunks))
            for part in chunks:
                text = (root / 'out' / part['name']).read_bytes()
                self.assertLessEqual(len(text), 128)
                self.assertEqual(hashlib.sha256(text).hexdigest(), part['text_sha256'])
                self.assertEqual(hashlib.sha256(base64.b64decode(text)).hexdigest(), part['sha256'])
            target = root / 'joined.tar.gz'
            tool.reassemble(manifest, root / 'out', target)
            self.assertEqual(target.read_bytes(), (root / 'out' / manifest['archive']['name']).read_bytes())
            target.unlink()
            (root / 'out' / chunks[0]['name']).write_text('AAAA')
            with self.assertRaises(ValueError):
                tool.reassemble(manifest, root / 'out', target)
            self.assertFalse(target.exists())
            with self.assertRaises(ValueError):
                tool.package_build(build, root / 'oversize', chunk_bytes=6 * 1024 * 1024 + 1)

    def test_pack_rejects_symlinks_and_output_inside_build(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = self.fixture(root)
            with self.assertRaises(ValueError):
                tool.package_build(build, build / 'out')
            (build / 'external').symlink_to(root)
            with self.assertRaises(ValueError):
                tool.package_build(build, root / 'out')

    def test_safe_extract_rejects_traversal_links_duplicates_and_special_files(self):
        tool = module()
        cases = [('.. /x', tarfile.REGTYPE), ('../escape', tarfile.REGTYPE), ('/escape', tarfile.REGTYPE),
                 ('x/../../escape', tarfile.REGTYPE), ('x\\escape', tarfile.REGTYPE),
                 ('link', tarfile.SYMTYPE), ('hard', tarfile.LNKTYPE), ('pipe', tarfile.FIFOTYPE)]
        # Whitespace in a normal filename is legal; the first case is an ordinary file.
        cases = cases[1:]
        for name, kind in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                archive = root / 'bad.tar.gz'
                with tarfile.open(archive, 'w:gz') as stream:
                    entry = tarfile.TarInfo(name)
                    entry.type = kind
                    entry.linkname = '../escape'
                    stream.addfile(entry)
                with self.assertRaises(ValueError):
                    tool.safe_extract(archive, root / 'extracted')
                self.assertFalse((root / 'escape').exists())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / 'bad.tar.gz'
            with tarfile.open(archive, 'w:gz') as stream:
                for _ in range(2):
                    stream.addfile(tarfile.TarInfo('same'))
            with self.assertRaises(ValueError):
                tool.safe_extract(archive, root / 'extracted')

    def test_extract_verifies_full_manifest_and_accepts_no_existing_destination(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = tool.package_build(self.fixture(root), root / 'out')
            archive = root / 'out' / manifest['archive']['name']
            destination = root / 'frontend'
            tool.safe_extract(archive, destination)
            tool.verify_frontend(destination)
            (destination / 'index.html').write_text('tampered')
            with self.assertRaises(ValueError):
                tool.verify_frontend(destination)
            with self.assertRaises(ValueError):
                tool.safe_extract(archive, destination)

    def test_release_manifest_covers_restored_pyodide_and_retains_sso_settings(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old = root / 'old'
            old.mkdir()
            compose = {'services': {'openwebui': {'image': tool.IMAGE, 'platform': 'linux/amd64',
                       'env_file': [{'path': '/opt/openwebui/private/private.env', 'format': 'raw'},
                                    {'path': '/opt/openwebui/private/sso.env', 'format': 'raw'}],
                       'environment': {'ENABLE_PASSWORD_AUTH': 'false'},
                       'volumes': [{'source': '/opt/openwebui/data', 'target': '/app/backend/data'}]}}}
            (old / 'compose.yaml').write_text(json.dumps(compose))
            (old / 'operations.py').write_text('pass\n')
            tool.write_source_manifest(old)
            build = self.fixture(root)
            manifest = tool.package_build(build, root / 'package')
            pyodide = root / 'official.tar.gz'
            with tarfile.open(pyodide, 'w:gz') as stream:
                entry = tarfile.TarInfo('./pyodide/runtime.js')
                entry.size = 8
                stream.addfile(entry, io.BytesIO(b'official'))
            release = root / 'new'
            tool.prepare_release(old, release, root / 'package' / manifest['archive']['name'],
                                 manifest['archive']['sha256'], pyodide, hashlib.sha256(pyodide.read_bytes()).hexdigest())
            new_compose = json.loads((release / 'compose.yaml').read_text())
            frontend_mount = new_compose['services']['openwebui']['volumes'].pop()
            self.assertEqual(new_compose, compose)
            self.assertEqual(frontend_mount, {'type': 'bind', 'source': '/opt/openwebui/current/frontend',
                                            'target': '/app/build', 'read_only': True, 'bind': {'create_host_path': False}})
            checksums = json.loads((release / 'source-sha256.json').read_text())
            actual = {p.relative_to(release).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                      for p in release.rglob('*') if p.is_file() and p.name != 'source-sha256.json'}
            self.assertEqual(checksums, actual)
            self.assertIn('frontend/pyodide/runtime.js', checksums)
            self.assertEqual((release / 'frontend/pyodide/runtime.js').read_bytes(), b'official')
            tool.verify_frontend(release / 'frontend')

    def test_runtime_verification_rejects_missing_readonly_mount_and_policy_drift(self):
        tool = module()
        expected = {'services': {'openwebui': {'image': tool.IMAGE,
                    'environment': {'ENABLE_PASSWORD_AUTH': 'false'},
                    'volumes': [{'type': 'bind', 'source': '/opt/openwebui/current/frontend',
                                 'target': '/app/build', 'read_only': True}]}}}
        runtime = {'Config': {'Image': tool.IMAGE, 'Env': ['ENABLE_PASSWORD_AUTH=false']},
                   'Mounts': [{'Source': '/opt/openwebui/current/frontend', 'Destination': '/app/build', 'RW': False}]}
        self.assertTrue(hasattr(tool, 'verify_runtime'), 'Runtime mount and environment verification is missing')
        tool.verify_runtime(runtime, expected)
        for changed in ({'Mounts': []}, {'Mounts': [dict(runtime['Mounts'][0], RW=True)]},
                        {'Config': {'Image': tool.IMAGE, 'Env': ['ENABLE_PASSWORD_AUTH=true']}},
                        {'Config': {'Image': 'wrong-image', 'Env': ['ENABLE_PASSWORD_AUTH=false']}}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                tool.verify_runtime(dict(runtime, **changed), expected)

    def test_resolved_compose_accepts_env_file_keys_but_rejects_declared_policy_drift(self):
        tool = module()
        expected = {'services': {'openwebui': {'image': tool.IMAGE,
                    'environment': {'ENABLE_PASSWORD_AUTH': 'false', 'PORT': '4880'}}}}
        resolved = {'services': {'openwebui': {'image': tool.IMAGE,
                    'environment': {'ENABLE_PASSWORD_AUTH': 'false', 'PORT': '4880',
                                    'WEBUI_SECRET_KEY': 'test-fixture-only',
                                    'OAUTH_CLIENT_ID': 'test-fixture-public-client'}}}}
        # Exercise the actual startup verifier at the Compose subprocess boundary.
        # Zero poll attempts avoids Docker/network and proves config passed by
        # reaching the separate startup deadline rather than rejecting env files.
        with patch.object(tool.subprocess, 'check_output', return_value=json.dumps(resolved).encode()):
            with self.assertRaisesRegex(ValueError, 'Bounded startup health deadline exceeded'):
                tool.wait_healthy(expected, attempts=0)
        for image, environment in ((tool.IMAGE, {'ENABLE_PASSWORD_AUTH': 'true', 'PORT': '4880'}),
                                   (tool.IMAGE, {'ENABLE_PASSWORD_AUTH': 'false'}),
                                   ('wrong-image', resolved['services']['openwebui']['environment'])):
            changed = {'services': {'openwebui': {'image': image, 'environment': environment}}}
            with self.subTest(image=image, keys=list(environment)):
                with patch.object(tool.subprocess, 'check_output', return_value=json.dumps(changed).encode()):
                    with self.assertRaisesRegex(ValueError, 'Resolved image or environment differs'):
                        tool.wait_healthy(expected, attempts=0)

    def test_public_health_requires_nexora_sso_and_disabled_password_form(self):
        tool = module()
        self.assertTrue(hasattr(tool, 'verify_public_config'), 'Public SSO config verification is missing')
        good = {'status': True, 'oauth': {'providers': {'oidc': 'Nexora'}},
                'features': {'auth': True, 'enable_login_form': False, 'enable_signup': False}}
        tool.verify_public_config(good)
        for config in ({}, dict(good, oauth={'providers': {}}),
                       dict(good, features=dict(good['features'], enable_login_form=True))):
            with self.subTest(config=config), self.assertRaises(ValueError):
                tool.verify_public_config(config)

    def test_generated_attachment_manifest_rejects_hash_disagreement(self):
        tool = module()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = tool.package_build(self.fixture(root), root / 'out')
            for part in manifest['chunks']:
                part['attachment_id'] = 'attachment_123'
            with self.assertRaises(ValueError):
                tool.emit_rollout_script(root / 'bad.sh', '/opt/openwebui/private/frontend.tar.gz', '0' * 64, manifest=manifest)

    def test_cli_packages_and_generated_shell_is_syntax_valid(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = self.fixture(root)
            result = subprocess.run([sys.executable, '-I', str(SCRIPT), '--build-dir', str(build), '--output-dir', str(root / 'out')], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = json.loads(result.stdout)
            shell = root / 'rollout.sh'
            generated = subprocess.run([sys.executable, '-I', str(SCRIPT), '--emit-rollout-script', str(shell),
                                        '--artifact-path', '/opt/openwebui/private/frontend.tar.gz',
                                        '--artifact-sha256', output['archive']['sha256']], capture_output=True, text=True)
            self.assertEqual(generated.returncode, 0, generated.stderr)
            self.assertEqual(subprocess.run(['bash', '-n', str(shell)], capture_output=True).returncode, 0)
            # Parse the actual embedded Python, without running production operations.
            body = shell.read_text().split("<<'VOICE_RELEASE_PY'\n", 1)[1].rsplit('\nVOICE_RELEASE_PY', 1)[0]
            compile(body, str(shell), 'exec')


if __name__ == '__main__':
    unittest.main()
