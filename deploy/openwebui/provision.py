#!/usr/bin/env python3
"""Bootstrap the private first admin and install only the owned Anywhere Function."""
import argparse
import json
import os
from pathlib import Path
import stat
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
import urllib.request

OWNER = 'anywhere-openwebui'
MAX_BYTES = 8 * 1024 * 1024


def read_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
            raise ValueError('Private current-user regular JSON file required')
        return json.load(stream)


def write_private(path, value):
    # Keep an existing file's inode: the running container has a read-only file bind.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'w') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('Private current-user regular JSON file required')
        stream.write(json.dumps(value) + '\n')
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())


class APIError(Exception):
    def __init__(self, status=None):
        self.status = status
        super().__init__('Open WebUI HTTP ' + str(status) if status else 'Open WebUI network outcome unknown')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class API:
    def __init__(self, base_url='http://127.0.0.1:4880'):
        parsed = urlsplit(base_url)
        if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
            raise ValueError('Provisioning requires a literal IPv4 loopback origin')
        self.base_url = base_url
        self.token = None
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def open(self, request):
        return self.opener.open(request, timeout=60)

    def request(self, method, path, payload=None):
        headers = {'Accept': 'application/json'}
        if self.token:
            headers['Authorization'] = 'Bearer ' + self.token
        data = None
        if payload is not None:
            data = json.dumps(payload).encode()
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with self.open(req) as response:
                raw = response.read(MAX_BYTES + 1)
                if len(raw) > MAX_BYTES:
                    raise ValueError('Oversized upstream response')
                return json.loads(raw)
        except HTTPError as error:
            error.close()
            raise APIError(error.code) from None
        except (URLError, TimeoutError, ConnectionError, OSError):
            raise APIError() from None


def authenticate(api, admin):
    config = api.request('GET', '/api/config')
    if config.get('version') not in (None, '0.12.4') or config.get('features', {}).get('enable_signup') is not False:
        raise ValueError('Pinned version with signup disabled required')
    signup = config.get('onboarding') is True
    route = '/api/v1/auths/signup' if signup else '/api/v1/auths/signin'
    form = {key: admin[key] for key in (('email', 'password', 'name') if signup else ('email', 'password'))}
    try:
        user = api.request('POST', route, form)
    except APIError as error:
        if error.status is not None:
            raise
        # A lost signup response must not create another account. Read once;
        # authenticate the same account only when onboarding has finished.
        if not signup or api.request('GET', '/api/config').get('onboarding', False) is not False:
            raise
        user = api.request('POST', '/api/v1/auths/signin', {key: admin[key] for key in ('email', 'password')})
    if not isinstance(user, dict) or user.get('role') != 'admin' or not isinstance(user.get('id'), str) or not user['id'] or not isinstance(user.get('token'), str) or not user['token']:
        raise ValueError('Authenticated owner admin required')
    api.token = user['token']
    return user


def authenticate_session(api, session, expected_user_id):
    """Validate a retained owner JWT without signup or password authentication."""
    if not isinstance(session, dict) or session.get('base_url') != api.base_url or session.get('role') != 'admin' or session.get('id') != expected_user_id:
        raise ValueError('Existing owner session must match the frozen mapping and loopback origin')
    token = session.get('token')
    if not isinstance(expected_user_id, str) or not expected_user_id or not isinstance(token, str) or not token or any(c.isspace() for c in token):
        raise ValueError('Protected existing owner JWT required')
    config = api.request('GET', '/api/config')
    if config.get('version') != '0.12.4' or config.get('onboarding', False) is not False or config.get('features', {}).get('enable_signup') is not False:
        raise ValueError('Existing pinned deployment with signup disabled required')
    api.token = token
    try:
        user = api.request('GET', '/api/v1/auths/')
        if not isinstance(user, dict) or user.get('id') != expected_user_id or user.get('role') != 'admin':
            raise ValueError('Existing session is not the expected owner admin')
    except Exception:
        api.token = None
        raise
    return user


def current_function(api):
    functions = api.request('GET', '/api/v1/functions/list')
    if not isinstance(functions, list):
        raise ValueError('Invalid Function list')
    matches = [value for value in functions if value.get('id') == 'anywhere']
    if len(matches) > 1:
        raise ValueError('Duplicate Anywhere Function')
    if not matches:
        return None
    value = api.request('GET', '/api/v1/functions/id/anywhere')
    if not isinstance(value, dict) or value.get('id') != 'anywhere' or value.get('meta', {}).get('deployment_owner') != OWNER:
        raise ValueError('Refuse foreign Function ID collision')
    return value


def upsert_pipe(api, content):
    compile(content, 'anywhere_pipe.py', 'exec')
    form = {'id': 'anywhere', 'name': 'Anywhere', 'content': content, 'meta': {'description': 'Private owner Discuss and Work through Anywhere', 'deployment_owner': OWNER}}
    current = current_function(api)
    operation = None
    if current is None:
        operation = '/api/v1/functions/create'
    elif any(current.get(key) != form[key] for key in ('name', 'content')):
        operation = '/api/v1/functions/id/anywhere/update'
    if operation:
        try:
            api.request('POST', operation, form)
        except APIError as error:
            if error.status is not None:
                raise
            # Never repeat an uncertain create/update; inspect the ID once below.
    current = current_function(api)
    if current is None or current.get('content') != content or current.get('name') != 'Anywhere':
        raise ValueError('Function mutation outcome unknown; inspect before rerunning')
    if not current.get('is_active'):
        try:
            api.request('POST', '/api/v1/functions/id/anywhere/toggle')
        except APIError as error:
            if error.status is not None:
                raise
        current = current_function(api)
    if not current or current.get('is_active') is not True:
        raise ValueError('Function activation outcome unknown; inspect before rerunning')
    return current


def assert_models(api):
    models = api.request('GET', '/api/models')
    ids = [item['id'] for item in models.get('data', [])]
    required = ['anywhere.discuss', 'anywhere.work']
    if sorted(ids) != required:
        raise ValueError('Exactly the two Anywhere manifolds must be available')
    return required


def provision(root, source, config_template=None, api=None, *, sso=False):
    root, source = Path(root), Path(source)
    api = api or API()
    mapping_path = root / 'private/anywhere.json'
    old = read_private(mapping_path)
    if sso:
        if config_template is not None:
            raise ValueError('SSO provisioning preserves the existing owner mapping')
        user = authenticate_session(api, read_private(root / 'private/session.json'), old.get('openwebui_user_id'))
    else:
        user = authenticate(api, read_private(root / 'private/admin.json'))
    mapping = read_private(config_template) if config_template else old.copy()
    if old and any(old.get(key) != value for key, value in mapping.items() if key != 'openwebui_user_id'):
        raise ValueError('Existing mapping differs; no grant replacement')
    if old.get('openwebui_user_id') not in (None, '', '00000000-0000-0000-0000-000000000000', user['id']):
        raise ValueError('Existing mapping belongs to another user')
    mapping['openwebui_user_id'] = user['id']
    write_private(mapping_path, mapping)
    write_private(root / 'private/session.json', {'base_url': api.base_url, 'token': api.token, 'id': user['id'], 'role': 'admin'})
    upsert_pipe(api, source.read_text())
    models = assert_models(api)
    config = api.request('GET', '/api/config')
    if config.get('onboarding') or config.get('features', {}).get('enable_signup') is not False:
        raise ValueError('Bootstrap must finish before public ingress')
    return {'user_id': user['id'], 'models': models}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path('/opt/openwebui'))
    parser.add_argument('--pipe-file', type=Path, required=True)
    parser.add_argument('--sso', action='store_true', help='Use the protected existing admin session; never signup or signin')
    args = parser.parse_args()
    try:
        result = provision(args.root, args.pipe_file, sso=args.sso)
        print(json.dumps(result))
        return 0
    except (ValueError, OSError, KeyError, APIError):
        print('Provisioning failed; inspect protected state and HTTP status without printing credentials', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
