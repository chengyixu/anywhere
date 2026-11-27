#!/usr/bin/env python3
"""Prepare a stopped-service Nexora SSO release; never activate or restart it."""
import argparse
import asyncio
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid

ISSUER = os.environ.get('OIDC_ISSUER', 'https://identity.example.com/api/auth')
DISCOVERY = ISSUER + '/.well-known/openid-configuration'
ORIGIN = os.environ.get('OPENWEBUI_PUBLIC_ORIGIN', 'https://openwebui.example.com')
CALLBACK = ORIGIN + '/oauth/oidc/login/callback'
IMAGE = 'ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1'
PROJECT = 'anywhere-openwebui'
OWNER = os.environ.get('OPENWEBUI_DEPLOYMENT_MARKER', 'openwebui-anywhere-1')
RELEASE_NAME = r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}'
SSO_ENV = {
    'ENABLE_PERSISTENT_CONFIG': 'false', 'ENABLE_OAUTH_PERSISTENT_CONFIG': 'false',
    'ENABLE_OAUTH': 'true', 'ENABLE_SIGNUP': 'false', 'ENABLE_OAUTH_SIGNUP': 'false',
    'ENABLE_LOGIN_FORM': 'false', 'ENABLE_PASSWORD_AUTH': 'false',
    'ENABLE_PASSWORD_CHANGE_FORM': 'false', 'OAUTH_MERGE_ACCOUNTS_BY_EMAIL': 'false',
    'ENABLE_OAUTH_ROLE_MANAGEMENT': 'false', 'ENABLE_OAUTH_GROUP_MANAGEMENT': 'false',
    'OAUTH_UPDATE_NAME_ON_LOGIN': 'true', 'OAUTH_UPDATE_EMAIL_ON_LOGIN': 'true',
    'OAUTH_CODE_CHALLENGE_METHOD': 'S256', 'OAUTH_TOKEN_ENDPOINT_AUTH_METHOD': 'none',
    'OPENID_PROVIDER_URL': DISCOVERY, 'OPENID_REDIRECT_URI': CALLBACK,
    # Keep central Nexora sessions alive when signing out of this application.
    'OPENID_END_SESSION_ENDPOINT': ORIGIN + '/auth',
    'OAUTH_PROVIDER_NAME': 'Nexora', 'OAUTH_SCOPES': 'openid profile email',
}


def private_read(path, *, limit=65536):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > limit:
            raise ValueError('Protected current-user regular file required')
        return stream.read()


def private_create(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())


def validate_migration(value):
    if not isinstance(value, dict) or set(value) != {'expected_user_id', 'issuer', 'subject', 'client_id'}:
        raise ValueError('Explicit protected subject mapping required')
    user_id, subject, client_id = (value[key] for key in ('expected_user_id', 'subject', 'client_id'))
    if not isinstance(user_id, str) or str(uuid.UUID(user_id)) != user_id:
        raise ValueError('Existing Open WebUI user UUID required')
    if value['issuer'] != ISSUER or not isinstance(subject, str) or not 0 < len(subject) <= 255 or any(ord(c) < 32 or ord(c) == 127 for c in subject):
        raise ValueError('Approved issuer and signed opaque subject required')
    if not isinstance(client_id, str) or not re.fullmatch(r'[A-Za-z0-9._~-]{1,256}', client_id):
        raise ValueError('Protected public client ID required')
    return value


def validate_identity(migration, client, discovery):
    """Client is normalized registration evidence, never a client secret or password."""
    validate_migration(migration)
    expected = {
        'client_id': migration['client_id'], 'issuer': ISSUER,
        'redirect_uris': [CALLBACK], 'allowed_origins': [ORIGIN],
        'token_endpoint_auth_method': 'none', 'require_pkce': True,
        'grant_types': ['authorization_code'], 'response_types': ['code'],
    }
    if not isinstance(client, dict) or client != expected:
        raise ValueError('Exact approved public PKCE client registration required')
    if not isinstance(discovery, dict) or discovery.get('issuer') != ISSUER:
        raise ValueError('Approved discovery issuer required')
    for key in ('authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint'):
        endpoint = discovery.get(key)
        if not isinstance(endpoint, str) or not endpoint.startswith(ISSUER + '/') or any(c in endpoint for c in ('?', '#', '\\')) or any(ord(c) < 33 for c in endpoint):
            raise ValueError('Identity endpoints must stay within the approved issuer')
    for key, required in (('code_challenge_methods_supported', ['S256']),
                          ('response_types_supported', ['code']), ('grant_types_supported', ['authorization_code']),
                          ('scopes_supported', ['openid', 'profile', 'email'])):
        values = discovery.get(key)
        if not isinstance(values, list) or not set(required).issubset(values):
            raise ValueError('Discovery must advertise the approved public PKCE flow')
    return migration.copy()


def assert_stopped(root):
    result = subprocess.run(['docker', 'compose', '-p', PROJECT, '-f', str(Path(root) / 'current/compose.yaml'),
                             'ps', '--status', 'running', '-q'], check=True, capture_output=True, text=True)
    if result.stdout.strip():
        raise ValueError('Stop the dedicated Open WebUI service before SSO preparation or linkage')


def protected_directory(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('Owned mode0700 directory required')


def regular_tree(path, *, allow_python_cache=False):
    values = {}
    for item in sorted(path.rglob('*')):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            raise ValueError('Regular immutable deployment files required')
        if stat.S_ISREG(info.st_mode):
            # Importing retained deployment helpers generates these files without
            # changing their sources. Never copy them into a new release, and
            # never relax snapshot checks or ignore unknown cache contents.
            cached = re.fullmatch(r'([A-Za-z_][A-Za-z0-9_]*)\.cpython-[0-9]{2,3}(?:\.opt-[12])?\.pyc', item.name)
            if allow_python_cache and item.parent.name == '__pycache__' and cached:
                source = item.parent.parent / (cached[1] + '.py')
                if source.is_file() and not source.is_symlink():
                    continue
            values[str(item.relative_to(path))] = item.read_bytes()
    return values


def hashes(files):
    return {name: hashlib.sha256(value).hexdigest() for name, value in files.items()}


def deployment(root):
    root = Path(root).absolute()
    protected_directory(root)
    root = root.resolve(strict=True)
    marker = root / 'deployment-owner'
    if marker.is_symlink() or marker.read_text().strip() != OWNER:
        raise ValueError('Dedicated deployment marker required')
    for name in ('private', 'data', 'backups', 'releases'):
        protected_directory(root / name)
    current = root / 'current'
    if not current.is_symlink():
        raise ValueError('Existing managed current release required')
    release = current.resolve(strict=True)
    if release.parent != root / 'releases' or not re.fullmatch(RELEASE_NAME, release.name):
        raise ValueError('Current release must be retained under the dedicated releases directory')
    protected_directory(release)
    files = regular_tree(release, allow_python_cache=True)
    manifest = json.loads(files.pop('source-sha256.json'))
    if manifest != hashes(files):
        raise ValueError('Existing release checksum mismatch')
    compose = json.loads(files['compose.yaml'])
    if set(compose.get('services', {})) != {'openwebui'}:
        raise ValueError('Dedicated single-service release required')
    service = compose['services']['openwebui']
    if service.get('image') != IMAGE or service.get('platform') != 'linux/amd64':
        raise ValueError('Existing pinned official image required')
    if service.get('network_mode') != 'host' or service.get('environment', {}).get('WEBUI_URL') not in (ORIGIN, '${WEBUI_URL:-' + ORIGIN + '}') or service['environment'].get('CORS_ALLOW_ORIGIN') not in (ORIGIN, '${WEBUI_URL:-' + ORIGIN + '}'):
        raise ValueError('Existing approved origin and networking required')
    raw_env = [{'path': '${OPENWEBUI_PRIVATE_ENV:-/opt/openwebui/private/private.env}', 'format': 'raw'}]
    absolute_env = [{'path': str(root / 'private/private.env'), 'format': 'raw'}]
    if service.get('env_file') not in (raw_env, absolute_env):
        raise ValueError('Existing session-only private env file required')
    if not re.fullmatch(r'WEBUI_SECRET_KEY=[A-Za-z0-9_-]{60,}\n', private_read(root / 'private/private.env')):
        raise ValueError('Existing session key must remain unchanged')
    return root, release, files, compose


def validate_snapshot(root, snapshot, release, migration):
    snapshot = Path(snapshot).absolute()
    protected_directory(snapshot)
    snapshot = snapshot.resolve(strict=True)
    if snapshot.parent != root / 'backups':
        raise ValueError('Rollback snapshot must be in the dedicated backup directory')
    protected_directory(snapshot)
    manifest = json.loads(private_read(snapshot / 'snapshot.json'))
    files = regular_tree(snapshot)
    files.pop('snapshot.json')
    if manifest.get('consistent') != 'stopped-service' or manifest.get('release') != release.name or manifest.get('files') != hashes(files):
        raise ValueError('Matching stopped-service rollback snapshot checksum required')
    required = {'data/webui.db', 'data/anywhere/mappings.sqlite3', 'private/private.env', 'private/admin.json',
                'private/session.json', 'private/anywhere.json', 'private/schemas.json'}
    if not required.issubset(files):
        raise ValueError('Rollback snapshot must include both databases and private auth/mapping state')
    for name in ('private/private.env', 'private/admin.json', 'private/session.json', 'private/anywhere.json', 'private/schemas.json'):
        if private_read(root / name, limit=1024 * 1024 if name == 'private/schemas.json' else 65536).encode() != files[name]:
            raise ValueError('Current private state differs from rollback snapshot')
    mapping = json.loads(private_read(root / 'private/anywhere.json'))
    if mapping.get('openwebui_user_id') != migration['expected_user_id']:
        raise ValueError('Frozen Anywhere owner mapping must match the signed migration')
    return snapshot


def prepare_release(root, release_name, migration_file, client_file, discovery_file, *, snapshot):
    if not re.fullmatch(RELEASE_NAME, release_name):
        raise ValueError('Fresh bounded release name required')
    identity = validate_identity(*(json.loads(private_read(path)) for path in (migration_file, client_file, discovery_file)))
    root, current, files, compose = deployment(root)
    if release_name == current.name:
        raise ValueError('Use a new immutable release')
    assert_stopped(root)
    validate_snapshot(root, snapshot, current, identity)
    service = compose['services']['openwebui']
    env = service['environment']
    if any(key in env for key in ('OAUTH_CLIENT_ID', 'OAUTH_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GITHUB_CLIENT_ID', 'MICROSOFT_CLIENT_ID')):
        raise ValueError('Inspect pre-existing OAuth configuration before migration')
    env.update(SSO_ENV)
    service['env_file'].append({'path': str(root / 'private/sso.env'), 'format': 'raw'})
    files['compose.yaml'] = (json.dumps(compose, indent=2) + '\n').encode()
    # These are the only reviewed helper replacements; every application,
    # ingress, schema and other deployment file retains its current bytes.
    for name in ('sso.py', 'provision.py', 'operations.py'):
        source = Path(__file__).resolve().parent / name
        if source.is_symlink() or not source.is_file():
            raise ValueError('Reviewed SSO and session-aware provisioning helpers required')
        files[name] = source.read_bytes()
        compile(files[name], name, 'exec')
    files['source-sha256.json'] = (json.dumps(hashes(files), sort_keys=True, indent=2) + '\n').encode()
    env_file = root / 'private/sso.env'
    env_text = 'OAUTH_CLIENT_ID=' + identity['client_id'] + '\n'
    existing_env = env_file.exists() or env_file.is_symlink()
    if existing_env and private_read(env_file) != env_text:
        raise ValueError('Existing SSO env differs; never overwrite protected runtime state')
    release = root / 'releases' / release_name
    if release.exists() or release.is_symlink():
        protected_directory(release)
        if regular_tree(release, allow_python_cache=True) != files or not existing_env:
            raise ValueError('Immutable release differs; use a fresh release name')
        return release
    stage, created_env = None, False
    try:
        stage = Path(tempfile.mkdtemp(prefix='.sso-', dir=root / 'releases'))
        for name, value in files.items():
            target = stage / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            target.write_bytes(value)
            target.chmod(0o600)
        if not existing_env:
            # O_EXCL prevents replacing any pre-existing bind-mounted file.
            private_create(env_file, env_text)
            created_env = True
        assert_stopped(root)
        stage.rename(release)
        stage = None
        return release
    except BaseException:
        if created_env:
            env_file.unlink()
        raise
    finally:
        if stage is not None:
            shutil.rmtree(stage)


async def link_subject(users, migration):
    """One explicit update through installed Users; preserve UUID, role and other providers."""
    validate_migration(migration)
    user_id, subject = migration['expected_user_id'], migration['subject']
    owner = await users.get_user_by_id(user_id)
    if owner is None or owner.id != user_id or owner.role != 'admin':
        raise ValueError('Existing owner admin required; no account creation')
    previous = copy.deepcopy(owner.oauth or {})
    if not isinstance(previous, dict) or ('oidc' in previous and previous['oidc'] != {'sub': subject}):
        raise ValueError('Existing OIDC subject differs; no automatic replacement')
    mapped = await users.get_user_by_oauth_sub('oidc', subject)
    if mapped is not None and mapped.id != user_id:
        raise ValueError('Signed subject is already owned by another account')
    if 'oidc' in previous:
        if mapped is None:
            raise ValueError('Existing subject lookup is inconsistent')
        return {'linked': True, 'already_linked': True}
    expected = dict(previous, oidc={'sub': subject})
    try:
        await users.update_user_oauth_by_id(user_id, 'oidc', subject)
    except Exception:
        # The DB may have committed before the response failed. Inspect once;
        # never retry an uncertain write or issue a compensating replacement.
        pass
    owner = await users.get_user_by_id(user_id)
    mapped = await users.get_user_by_oauth_sub('oidc', subject)
    if owner is None or owner.id != user_id or owner.role != 'admin' or owner.oauth != expected or mapped is None or mapped.id != user_id:
        raise ValueError('Subject linkage outcome unknown; inspect protected state before rerunning')
    return {'linked': True, 'already_linked': False}


async def link_and_dispose(users, migration, async_engine, engine):
    """Close pooled aiosqlite workers before the one-shot event loop exits."""
    try:
        return await link_subject(users, migration)
    finally:
        try:
            await async_engine.dispose()
        finally:
            engine.dispose()


def link_command(root, release_name, migration_file, snapshot):
    root, current, _, _ = deployment(root)
    migration_file = Path(migration_file).absolute()
    identity = validate_migration(json.loads(private_read(migration_file)))
    assert_stopped(root)
    validate_snapshot(root, snapshot, current, identity)
    if not re.fullmatch(RELEASE_NAME, release_name):
        raise ValueError('Prepared release name required')
    release = root / 'releases' / release_name
    protected_directory(release)
    prepared = regular_tree(release, allow_python_cache=True)
    if json.loads(prepared.pop('source-sha256.json')) != hashes(prepared):
        raise ValueError('Prepared release checksum mismatch')
    service = json.loads(prepared['compose.yaml'])['services']['openwebui']
    if service.get('image') != IMAGE or any(service['environment'].get(key) != value for key, value in SSO_ENV.items()):
        raise ValueError('Prepared SSO configuration required')
    if private_read(root / 'private/sso.env') != 'OAUTH_CLIENT_ID=' + identity['client_id'] + '\n':
        raise ValueError('Migration client and runtime env differ')
    for path in (root / 'data', migration_file, Path(__file__).resolve()):
        if ',' in str(path):
            raise ValueError('Docker bind path must not contain commas')
    return ['docker', 'run', '--rm', '--pull=never', '--network', 'none', '--entrypoint', 'python',
            '--env-file', str(root / 'private/private.env'),
            '--env', 'DATA_DIR=/app/backend/data', '--env', 'DATABASE_URL=sqlite:////app/backend/data/webui.db',
            '--env', 'ENABLE_PERSISTENT_CONFIG=false', '--env', 'OFFLINE_MODE=true', '--env', 'ENABLE_DB_MIGRATIONS=false',
            '--mount', 'type=bind,src=' + str(root / 'data') + ',dst=/app/backend/data',
            '--mount', 'type=bind,src=' + str(migration_file) + ',dst=/run/openwebui-migration.json,readonly',
            '--mount', 'type=bind,src=' + str(Path(__file__).resolve()) + ',dst=/run/openwebui-sso.py,readonly',
            IMAGE, '-I', '-B', '-c',
            "import runpy,sys;sys.path.insert(0,'/app/backend');runpy.run_path('/run/openwebui-sso.py',run_name='__main__')",
            'link-in-container', '--migration-file', '/run/openwebui-migration.json']


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    for name in ('prepare', 'link-command'):
        command = commands.add_parser(name)
        command.add_argument('--root', type=Path, default=Path('/opt/openwebui'))
        command.add_argument('--release', required=True)
        command.add_argument('--migration-file', type=Path, required=True)
        command.add_argument('--snapshot', type=Path, required=True)
        if name == 'prepare':
            command.add_argument('--client-file', type=Path, required=True)
            command.add_argument('--discovery-file', type=Path, required=True)
    commands.add_parser('link-in-container').add_argument('--migration-file', type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.operation == 'prepare':
            release = prepare_release(args.root, args.release, args.migration_file, args.client_file, args.discovery_file, snapshot=args.snapshot)
            print(json.dumps({'prepared': str(release), 'activation': 'manual-after-subject-link', 'rollback': str(args.snapshot)}))
        elif args.operation == 'link-command':
            print(shlex.join(link_command(args.root, args.release, args.migration_file, args.snapshot)))
        else:
            if os.environ.get('DATA_DIR') != '/app/backend/data' or os.environ.get('DATABASE_URL') != 'sqlite:////app/backend/data/webui.db' or not Path('/app/backend/open_webui/models/users.py').is_file():
                raise ValueError('Run only through the emitted stopped-service same-image container command')
            identity = validate_migration(json.loads(private_read(args.migration_file)))
            from open_webui.models.users import Users
            from open_webui.internal.db import async_engine, engine
            print(json.dumps(asyncio.run(link_and_dispose(Users, identity, async_engine, engine))))
        return 0
    except Exception:
        print('SSO operation failed; inspect protected evidence, stopped-service snapshot and retained command status without printing credentials', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
