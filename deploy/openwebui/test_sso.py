"""Bounded SSO preparation and official Users/session boundary contracts."""
import asyncio
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ISSUER = 'https://identity.example.com/api/auth'
DISCOVERY = ISSUER + '/.well-known/openid-configuration'
ORIGIN = 'https://openwebui.example.com'
CALLBACK = ORIGIN + '/oauth/oidc/login/callback'
USER_ID = '11111111-1111-4111-8111-111111111111'
SUBJECT = 'opaque-signed-subject-without-uuid-shape'


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def private(path, value):
    path.write_text(value if isinstance(value, str) else json.dumps(value) + '\n')
    path.chmod(0o600)
    return path


def migration():
    return dict(expected_user_id=USER_ID, issuer=ISSUER, subject=SUBJECT, client_id='protected-client')


def discovery():
    return dict(issuer=ISSUER, authorization_endpoint=ISSUER + '/oauth2/authorize',
                token_endpoint=ISSUER + '/oauth2/token', jwks_uri=ISSUER + '/jwks',
                userinfo_endpoint=ISSUER + '/oauth2/userinfo', response_types_supported=['code'],
                grant_types_supported=['authorization_code'], scopes_supported=['openid', 'profile', 'email'],
                code_challenge_methods_supported=['S256'], token_endpoint_auth_methods_supported=['none'])


def client():
    # Normalized evidence from the registered identity client, not credentials.
    return dict(client_id='protected-client', issuer=ISSUER, redirect_uris=[CALLBACK],
                allowed_origins=[ORIGIN], token_endpoint_auth_method='none', require_pkce=True,
                grant_types=['authorization_code'], response_types=['code'])


class FakeUsers:
    """Only the installed official async Users boundary is substituted."""
    def __init__(self, oauth=None, foreign=False, failure=None):
        self.owner = SimpleNamespace(id=USER_ID, role='admin', oauth=copy.deepcopy(oauth or {}))
        self.foreign = SimpleNamespace(id='22222222-2222-4222-8222-222222222222', role='user', oauth={}) if foreign else None
        self.updates = 0
        self.failure = failure
        self.chats = {'existing-chat': USER_ID}

    async def get_user_by_id(self, user_id):
        if user_id != USER_ID:
            return None
        return copy.deepcopy(self.owner)

    async def get_user_by_oauth_sub(self, provider, sub):
        if provider != 'oidc' or sub != SUBJECT:
            raise AssertionError('Incorrect official provider/sub signature')
        if self.foreign:
            return self.foreign
        if self.owner.oauth.get('oidc', {}).get('sub') == sub:
            return copy.deepcopy(self.owner)
        return None

    async def update_user_oauth_by_id(self, user_id, provider, sub):
        if (user_id, provider, sub) != (USER_ID, 'oidc', SUBJECT):
            raise AssertionError('Incorrect official update signature')
        self.updates += 1
        if self.failure == 'before':
            raise RuntimeError('private database failure')
        self.owner.oauth[provider] = {'sub': sub}
        if self.failure == 'after':
            raise RuntimeError('private lost response')
        if self.failure == 'provider-loss':
            self.owner.oauth = {'oidc': {'sub': sub}}
        return copy.deepcopy(self.owner)


class SSOContracts(unittest.TestCase):
    def setUp(self):
        self.sso = load('sso') if (HERE / 'sso.py').exists() else SimpleNamespace()

    def helper(self, name):
        helper = getattr(self.sso, name, None)
        self.assertTrue(callable(helper), 'Missing bounded SSO helper: ' + name)
        return helper

    def tree(self, directory):
        base = Path(directory).resolve() / 'service'
        base.mkdir(mode=0o700)
        for name in ('private', 'data', 'data/anywhere', 'backups', 'releases', 'releases/original'):
            (base / name).mkdir(mode=0o700, parents=True)
        (base / 'deployment-owner').write_text('openwebui-anywhere-20261028\n')
        release = base / 'releases/original'
        for name in ('compose.yaml', 'nginx.conf', 'host.py', 'provision.py', 'operations.py'):
            shutil.copyfile(HERE / name, release / name)
        (release / 'anywhere_pipe.py').write_text('class Pipe: pass\n')
        (release / 'schemas.json').write_text('{}\n')
        checksums = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in release.iterdir()}
        (release / 'source-sha256.json').write_text(json.dumps(checksums))
        (base / 'current').symlink_to(release)
        private(base / 'private/private.env', 'WEBUI_SECRET_KEY=' + 'K' * 64 + '\n')
        private(base / 'private/admin.json', {'email': 'bootstrap@local.invalid', 'password': 'retired-bootstrap-password', 'name': 'Owner'})
        private(base / 'private/session.json', {'base_url': 'http://127.0.0.1:4880', 'id': USER_ID, 'role': 'admin', 'token': 'private-jwt'})
        private(base / 'private/anywhere.json', {'openwebui_user_id': USER_ID, 'owner_id': 'local-owner', 'token': 'private-anywhere-token'})
        private(base / 'private/schemas.json', (HERE.parent.parent / 'contracts/schemas.json').read_text())
        for name in ('data/webui.db', 'data/anywhere/mappings.sqlite3'):
            with sqlite3.connect(base / name) as db:
                db.execute('CREATE TABLE chats (id TEXT, user_id TEXT)')
                db.execute('INSERT INTO chats VALUES (?, ?)', ('retained-chat', USER_ID))
        operations = load('operations')
        snapshot = base / 'backups/pre-sso'
        with patch.object(operations, 'container_running', return_value=False):
            operations.snapshot(snapshot, base)
        inputs = Path(directory)
        files = [private(inputs / name, value) for name, value in (
            ('migration.json', migration()), ('client.json', client()), ('discovery.json', discovery()))]
        return base, snapshot, files

    def prepare(self, base, snapshot, files):
        return self.helper('prepare_release')(base, 'nexora-sso', *files, snapshot=snapshot)

    def test_public_client_discovery_and_protected_subject_are_validated(self):
        validate = self.helper('validate_identity')
        result = validate(migration(), client(), discovery())
        self.assertEqual(result['subject'], SUBJECT)
        self.assertEqual(result['expected_user_id'], USER_ID)
        # Nexora omits public none from discovery; exact registered client evidence
        # supplies the auth method and Authlib receives it explicitly.
        metadata = discovery()
        metadata['token_endpoint_auth_methods_supported'] = ['client_secret_basic', 'client_secret_post']
        self.assertEqual(validate(migration(), client(), metadata)['subject'], SUBJECT)
        for field, value in (('issuer', ISSUER + '/other'), ('subject', ''), ('client_id', 'other'), ('expected_user_id', SUBJECT)):
            changed = migration()
            changed[field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                validate(changed, client(), discovery())

    def test_identity_evidence_rejects_extra_redirect_origin_secret_and_missing_pkce(self):
        validate = self.helper('validate_identity')
        for key, value in (('redirect_uris', [CALLBACK, ORIGIN + '/other']), ('allowed_origins', ['https://foreign.invalid']),
                           ('token_endpoint_auth_method', 'client_secret_post'), ('require_pkce', False),
                           ('client_secret', 'private-secret'), ('grant_types', ['authorization_code', 'password']),
                           ('response_types', ['token'])):
            changed = client()
            changed[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(migration(), changed, discovery())
        for key, value in (('issuer', 'https://foreign.invalid'), ('token_endpoint', 'https://foreign.invalid/token'),
                           ('code_challenge_methods_supported', ['plain']),
                           ('scopes_supported', ['openid']), ('response_types_supported', ['token'])):
            changed = discovery()
            changed[key] = value
            with self.subTest(discovery=key), self.assertRaises(ValueError):
                validate(migration(), client(), changed)

    def test_release_preserves_image_private_inodes_chats_and_current(self):
        with tempfile.TemporaryDirectory() as directory:
            base, snapshot, files = self.tree(directory)
            before = {str(p.relative_to(base)): (p.read_bytes(), p.stat().st_ino) for p in (base / 'private').iterdir()}
            original = json.loads((base / 'current/compose.yaml').read_text())
            # A retained release can contain an older operations helper. The new
            # release must use the reviewed connection-closure repair.
            old_operations = base / 'current/operations.py'
            old_operations.write_text('pass  # retained original helper\n')
            old_hashes_path = base / 'current/source-sha256.json'
            old_hashes = json.loads(old_hashes_path.read_text())
            old_hashes['operations.py'] = hashlib.sha256(old_operations.read_bytes()).hexdigest()
            old_hashes_path.write_text(json.dumps(old_hashes))
            self.helper('assert_stopped')
            with patch.object(self.sso, 'assert_stopped'):
                release = self.prepare(base, snapshot, files)
            self.assertEqual((base / 'current').resolve().name, 'original')
            service = json.loads((release / 'compose.yaml').read_text())['services']['openwebui']
            self.assertEqual(service['image'], original['services']['openwebui']['image'])
            self.assertEqual(service['volumes'], original['services']['openwebui']['volumes'])
            self.assertEqual((release / 'anywhere_pipe.py').read_bytes(), (base / 'current/anywhere_pipe.py').read_bytes())
            self.assertEqual((release / 'provision.py').read_bytes(), (HERE / 'provision.py').read_bytes())
            self.assertEqual((release / 'sso.py').read_bytes(), (HERE / 'sso.py').read_bytes())
            self.assertEqual((release / 'operations.py').read_bytes(), (HERE / 'operations.py').read_bytes())
            self.assertEqual((release / 'host.py').read_bytes(), (base / 'current/host.py').read_bytes())
            self.assertNotIn('OAUTH_CLIENT_ID', service['environment'])
            self.assertNotIn('OAUTH_CLIENT_SECRET', service['environment'])
            self.assertEqual(service['env_file'][-1], {'path': str(base / 'private/sso.env'), 'format': 'raw'})
            self.assertEqual((base / 'private/sso.env').read_text(), 'OAUTH_CLIENT_ID=protected-client\n')
            env = service['environment']
            self.assertEqual((env['OPENID_PROVIDER_URL'], env['OPENID_REDIRECT_URI']), (DISCOVERY, CALLBACK))
            self.assertEqual((env['OAUTH_PROVIDER_NAME'], env['OAUTH_SCOPES']), ('Nexora', 'openid profile email'))
            self.assertEqual((env['OAUTH_CODE_CHALLENGE_METHOD'], env['OAUTH_TOKEN_ENDPOINT_AUTH_METHOD']), ('S256', 'none'))
            for key in ('ENABLE_SIGNUP', 'ENABLE_OAUTH_SIGNUP', 'ENABLE_LOGIN_FORM', 'ENABLE_PASSWORD_AUTH', 'ENABLE_PASSWORD_CHANGE_FORM',
                        'OAUTH_MERGE_ACCOUNTS_BY_EMAIL', 'ENABLE_OAUTH_ROLE_MANAGEMENT', 'ENABLE_OAUTH_GROUP_MANAGEMENT',
                        'ENABLE_OAUTH_PERSISTENT_CONFIG', 'ENABLE_PERSISTENT_CONFIG'):
                self.assertEqual(env[key], 'false', key)
            self.assertEqual(env['ENABLE_OAUTH'], 'true')
            self.assertEqual(env['OAUTH_UPDATE_NAME_ON_LOGIN'], 'true')
            self.assertEqual(env['OAUTH_UPDATE_EMAIL_ON_LOGIN'], 'true')
            self.assertEqual(env['OPENID_END_SESSION_ENDPOINT'], ORIGIN + '/auth')
            for name, (content, inode) in before.items():
                self.assertEqual(((base / name).read_bytes(), (base / name).stat().st_ino), (content, inode))
            self.assertEqual(stat.S_IMODE((base / 'private/sso.env').stat().st_mode), 0o600)
            with sqlite3.connect(base / 'data/webui.db') as db:
                self.assertEqual(db.execute('SELECT * FROM chats').fetchall(), [('retained-chat', USER_ID)])
            checksums = json.loads((release / 'source-sha256.json').read_text())
            for name, digest in checksums.items():
                self.assertEqual(hashlib.sha256((release / name).read_bytes()).hexdigest(), digest)

    def test_release_ignores_only_generated_cpython_cache_and_snapshot_stays_strict(self):
        with tempfile.TemporaryDirectory() as directory:
            base, snapshot, files = self.tree(directory)
            cache = base / 'current/__pycache__'
            cache.mkdir()
            (cache / 'operations.cpython-312.pyc').write_bytes(b'generated cache')
            self.helper('assert_stopped')
            with patch.object(self.sso, 'assert_stopped'):
                release = self.prepare(base, snapshot, files)
                self.assertFalse((release / '__pycache__').exists())
                # Generated caches are harmless on both retained releases.
                (release / '__pycache__').mkdir()
                (release / '__pycache__/provision.cpython-312.opt-1.pyc').write_bytes(b'generated cache')
                self.assertEqual(self.prepare(base, snapshot, files), release)
                self.assertIn('link-in-container', self.helper('link_command')(base, release.name, files[0], snapshot))
                unknown = cache / 'unexpected.json'
                unknown.write_text('{}')
                with self.assertRaises(ValueError):
                    self.prepare(base, snapshot, files)
                unknown.unlink()
                (cache / 'absent.cpython-312.pyc').write_bytes(b'no matching source')
                with self.assertRaises(ValueError):
                    self.prepare(base, snapshot, files)
                (cache / 'absent.cpython-312.pyc').unlink()
                (cache / 'linked.cpython-312.pyc').symlink_to(cache / 'operations.cpython-312.pyc')
                with self.assertRaises(ValueError):
                    self.prepare(base, snapshot, files)
                (cache / 'linked.cpython-312.pyc').unlink()
                snapshot_cache = snapshot / 'private/__pycache__'
                snapshot_cache.mkdir()
                (snapshot / 'private/operations.py').write_text('pass\n')
                (snapshot_cache / 'operations.cpython-312.pyc').write_bytes(b'untracked snapshot cache')
                with self.assertRaises(ValueError):
                    self.prepare(base, snapshot, files)

    def test_invalid_snapshot_mapping_or_mutable_release_leaves_no_overlay(self):
        for failure in ('snapshot-hash', 'snapshot-release', 'snapshot-missing-db', 'mapping-owner', 'source-hash', 'wrong-image', 'client-permissions'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                base, snapshot, files = self.tree(directory)
                if failure == 'snapshot-hash':
                    (snapshot / 'private/admin.json').write_text('{}')
                elif failure == 'snapshot-release':
                    manifest = json.loads((snapshot / 'snapshot.json').read_text())
                    manifest['release'] = 'other'
                    private(snapshot / 'snapshot.json', manifest)
                elif failure == 'snapshot-missing-db':
                    (snapshot / 'data/anywhere/mappings.sqlite3').unlink()
                elif failure == 'mapping-owner':
                    private(base / 'private/anywhere.json', {'openwebui_user_id': 'foreign'})
                elif failure == 'source-hash':
                    (base / 'current/anywhere_pipe.py').write_text('class Pipe: changed=True')
                elif failure == 'wrong-image':
                    path = base / 'current/compose.yaml'
                    compose = json.loads(path.read_text())
                    compose['services']['openwebui']['image'] = 'unapproved:latest'
                    path.write_text(json.dumps(compose))
                    hashes = json.loads((base / 'current/source-sha256.json').read_text())
                    hashes['compose.yaml'] = hashlib.sha256(path.read_bytes()).hexdigest()
                    (base / 'current/source-sha256.json').write_text(json.dumps(hashes))
                else:
                    files[1].chmod(0o644)
                self.helper('assert_stopped')
                with patch.object(self.sso, 'assert_stopped'), self.assertRaises((ValueError, OSError)):
                    self.prepare(base, snapshot, files)
                self.assertFalse((base / 'releases/nexora-sso').exists())
                self.assertFalse((base / 'private/sso.env').exists())

    def test_partial_preparation_does_not_select_release_or_replace_private_files(self):
        with tempfile.TemporaryDirectory() as directory:
            base, snapshot, files = self.tree(directory)
            self.helper('assert_stopped')
            create = self.helper('private_create')
            def fail(path, text):
                if Path(path).name == 'sso.env':
                    raise OSError('private filesystem failure')
                return create(path, text)
            with patch.object(self.sso, 'assert_stopped'), patch.object(self.sso, 'private_create', fail), self.assertRaises(OSError):
                self.prepare(base, snapshot, files)
            self.assertEqual((base / 'current').resolve().name, 'original')
            self.assertFalse((base / 'releases/nexora-sso').exists())
            self.assertEqual(sorted(p.name for p in (base / 'releases').iterdir()), ['original'])
            self.assertFalse((base / 'private/sso.env').exists())

    def test_subject_link_uses_official_merge_and_keeps_existing_owner_and_chats(self):
        link = self.helper('link_subject')
        users = FakeUsers({'github': {'sub': 'retained-provider'}})
        result = asyncio.run(link(users, migration()))
        self.assertTrue(result['linked'])
        self.assertEqual(users.owner.oauth, {'github': {'sub': 'retained-provider'}, 'oidc': {'sub': SUBJECT}})
        self.assertEqual(users.chats, {'existing-chat': USER_ID})
        self.assertEqual(users.owner.id, USER_ID)
        self.assertEqual(users.updates, 1)
        self.assertTrue(asyncio.run(link(users, migration()))['already_linked'])
        self.assertEqual(users.updates, 1)

    def test_subject_collision_missing_owner_or_mismatched_existing_subject_never_mutates(self):
        link = self.helper('link_subject')
        cases = [FakeUsers(foreign=True), FakeUsers({'oidc': {'sub': 'another-subject'}}), FakeUsers()]
        cases[-1].owner.role = 'user'
        for users in cases:
            with self.subTest(oauth=users.owner.oauth, role=users.owner.role), self.assertRaises(ValueError):
                asyncio.run(link(users, migration()))
            self.assertEqual(users.updates, 0)
        changed = migration()
        changed['expected_user_id'] = '22222222-2222-4222-8222-222222222222'
        users = FakeUsers()
        with self.assertRaises(ValueError):
            asyncio.run(link(users, changed))
        self.assertEqual(users.updates, 0)

    def test_uncertain_link_is_inspected_once_without_retry_or_compensating_mutation(self):
        link = self.helper('link_subject')
        for failure in ('before', 'after', 'provider-loss'):
            users = FakeUsers({'github': {'sub': 'retained-provider'}}, failure=failure)
            if failure == 'after':
                self.assertTrue(asyncio.run(link(users, migration()))['linked'])
            else:
                with self.assertRaises(ValueError) as raised:
                    asyncio.run(link(users, migration()))
                self.assertNotIn('private', str(raised.exception))
            self.assertEqual(users.updates, 1)
            self.assertEqual(users.chats, {'existing-chat': USER_ID})

    def test_one_shot_link_disposes_both_database_engines_even_on_failure(self):
        run = self.helper('link_and_dispose')
        for fail_link in (False, True):
            class AsyncEngine:
                disposed = False
                async def dispose(self):
                    self.disposed = True
            class Engine:
                disposed = False
                def dispose(self):
                    self.disposed = True
            async_engine, engine = AsyncEngine(), Engine()
            users = FakeUsers(failure='before' if fail_link else None)
            with self.subTest(fail_link=fail_link):
                if fail_link:
                    with self.assertRaises(ValueError):
                        asyncio.run(run(users, migration(), async_engine, engine))
                else:
                    self.assertTrue(asyncio.run(run(users, migration(), async_engine, engine))['linked'])
                self.assertTrue(async_engine.disposed)
                self.assertTrue(engine.disposed)

    def test_offline_command_binds_existing_data_and_protected_metadata_without_private_stdout(self):
        command = self.helper('link_command')
        with tempfile.TemporaryDirectory() as directory:
            base, snapshot, files = self.tree(directory)
            self.helper('assert_stopped')
            with patch.object(self.sso, 'assert_stopped'):
                release = self.prepare(base, snapshot, files)
                args = command(base, release.name, files[0], snapshot)
            self.assertEqual(args[:3], ['docker', 'run', '--rm'])
            self.assertIn('--pull=never', args)
            self.assertIn('ENABLE_DB_MIGRATIONS=false', args)
            self.assertIn('-B', args)
            self.assertEqual(args[args.index('--network') + 1], 'none')
            self.assertIn(str(base / 'private/private.env'), args)
            self.assertIn('type=bind,src=' + str(base / 'data') + ',dst=/app/backend/data', args)
            self.assertIn('link-in-container', args)
            self.assertNotIn(SUBJECT, json.dumps(args))
            self.assertNotIn(USER_ID, json.dumps(args))
            self.assertNotIn('protected-client', json.dumps(args))

    def test_running_service_blocks_preparation_and_cli_errors_do_not_print_secrets(self):
        check = self.helper('assert_stopped')
        with patch.object(self.sso.subprocess, 'run', return_value=SimpleNamespace(stdout='running-id\n')):
            with self.assertRaises(ValueError):
                check(Path('/opt/openwebui'))
        self.helper('main')
        with tempfile.TemporaryDirectory() as directory:
            base, snapshot, files = self.tree(directory)
            private(files[1], dict(client(), client_secret='must-not-print-this-secret'))
            output, errors = io.StringIO(), io.StringIO()
            with patch.object(self.sso, 'assert_stopped'), patch('sys.stdout', output), patch('sys.stderr', errors):
                status = self.sso.main(['prepare', '--root', str(base), '--release', 'nexora-sso', '--migration-file', str(files[0]),
                                        '--client-file', str(files[1]), '--discovery-file', str(files[2]), '--snapshot', str(snapshot)])
            self.assertEqual(status, 1)
            self.assertEqual(output.getvalue(), '')
            for secret in ('must-not-print-this-secret', SUBJECT, USER_ID, 'private-jwt', 'retired-bootstrap-password'):
                self.assertNotIn(secret, errors.getvalue())


class SessionProvisionContracts(unittest.TestCase):
    def test_sso_provision_validates_existing_jwt_and_owner_without_password_fallback(self):
        provision = load('provision')
        state = {'function': {'id': 'anywhere', 'name': 'Anywhere', 'content': 'class Pipe: pass\n',
                              'meta': {'deployment_owner': 'anywhere-openwebui'}, 'is_active': True}, 'calls': []}
        def request(api, method, path, payload=None):
            state['calls'].append((method, path))
            if path == '/api/config':
                return {'version': '0.12.4', 'features': {'enable_signup': False, 'enable_login_form': False}}
            if api.token != 'existing-protected-jwt':
                raise AssertionError('Existing session token required')
            if path == '/api/v1/auths/':
                return {'id': USER_ID, 'role': 'admin'}
            if path == '/api/v1/functions/list':
                return [state['function']]
            if path == '/api/v1/functions/id/anywhere':
                return state['function']
            if path == '/api/models':
                return {'data': [{'id': 'anywhere.discuss'}, {'id': 'anywhere.work'}]}
            raise AssertionError('Unexpected route: ' + path)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'private').mkdir(mode=0o700)
            private(root / 'private/session.json', {'base_url': 'http://127.0.0.1:4880', 'id': USER_ID, 'role': 'admin', 'token': 'existing-protected-jwt'})
            private(root / 'private/anywhere.json', {'openwebui_user_id': USER_ID, 'owner_id': 'local-owner'})
            pipe = root / 'pipe.py'
            pipe.write_text('class Pipe: pass\n')
            inode = (root / 'private/anywhere.json').stat().st_ino
            self.assertTrue(callable(getattr(provision, 'authenticate_session', None)), 'Existing protected-session authentication is missing')
            with patch.object(provision.API, 'request', request):
                result = provision.provision(root, pipe, sso=True)
            self.assertEqual(result['user_id'], USER_ID)
            self.assertEqual((root / 'private/anywhere.json').stat().st_ino, inode)
            self.assertFalse(any(method == 'POST' for method, _ in state['calls']))
            self.assertIn(('GET', '/api/v1/auths/'), state['calls'])
            self.assertFalse((root / 'private/admin.json').exists())

    def test_invalid_session_identity_role_origin_or_http_outcome_cannot_fall_back(self):
        provision = load('provision')
        authenticate = getattr(provision, 'authenticate_session', None)
        self.assertTrue(callable(authenticate), 'Existing protected-session authentication is missing')
        session = {'base_url': 'http://127.0.0.1:4880', 'id': USER_ID, 'role': 'admin', 'token': 'existing-protected-jwt'}
        for failure in ('identity', 'role', 'base-url', 'unauthorized', 'unknown'):
            calls = []
            def request(api, method, path, payload=None):
                calls.append((method, path))
                if path == '/api/config':
                    return {'version': '0.12.4', 'onboarding': False, 'features': {'enable_signup': False}}
                if failure in ('unauthorized', 'unknown'):
                    raise provision.APIError(401 if failure == 'unauthorized' else None)
                return {'id': 'foreign' if failure == 'identity' else USER_ID, 'role': 'user' if failure == 'role' else 'admin'}
            changed = dict(session)
            if failure == 'base-url':
                changed['base_url'] = 'https://foreign.invalid'
            with self.subTest(failure=failure), patch.object(provision.API, 'request', request), self.assertRaises((ValueError, provision.APIError)):
                authenticate(provision.API(), changed, USER_ID)
            self.assertFalse(any(method == 'POST' for method, _ in calls))


if __name__ == '__main__':
    unittest.main()
