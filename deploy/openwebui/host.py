#!/usr/bin/env python3
"""Explicit preparation and dedicated ingress on an authorized self-hosted Linux box."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import uuid

BASE = Path('/opt/openwebui')
HOSTNAME = os.environ.get('OPENWEBUI_PUBLIC_ORIGIN', 'https://openwebui.example.com')
SOURCE = Path(__file__).resolve().parent
DEPLOYMENT_OWNER = os.environ.get('OPENWEBUI_DEPLOYMENT_MARKER', 'openwebui-anywhere-1')
SITE = os.environ.get('OPENWEBUI_NGINX_SITE', 'openwebui-anywhere')
NGINX_AVAILABLE = Path('/etc/nginx/sites-available') / SITE
NGINX_ENABLED = Path('/etc/nginx/sites-enabled') / SITE
CERTIFICATE = Path(f'/etc/letsencrypt/live/{SITE}/fullchain.pem')
RENEW_HOOK = Path(f'/etc/letsencrypt/renewal-hooks/deploy/{SITE}')
EXPECTED_PUBLIC_IP = os.environ.get('OPENWEBUI_EXPECTED_IP', '')


def private_read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
            raise ValueError('Credential must be current-user owned, mode0600, regular and at most 64 KiB')
        return stream.read()


def schema_read(path):
    """Canonical generated schemas have their own bounded, non-secret file contract."""
    limit = 1024 * 1024
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('Schema must be a regular file at most 1 MiB')
        value = stream.read(limit + 1)
        if len(value) > limit:
            raise ValueError('Schema exceeds 1 MiB')
        return value


def private_create(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())


def credentials(private, email, name):
    if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email):
        raise ValueError('A local login email identifier is required')
    env = private / 'private.env'
    if env.exists() or env.is_symlink():
        if not re.fullmatch(r'WEBUI_SECRET_KEY=[A-Za-z0-9_-]{60,}\n', private_read(env)):
            raise ValueError('Existing private.env is invalid; never regenerate a used session key')
    else:
        private_create(env, f'WEBUI_SECRET_KEY={secrets.token_urlsafe(48)}\n')
    path = private / 'admin.json'
    if path.exists() or path.is_symlink():
        admin = json.loads(private_read(path))
        if admin.get('email') != email or admin.get('name') != name or not admin.get('password'):
            raise ValueError('Existing admin identity differs; no automatic account changes')
    else:
        private_create(path, json.dumps({'email': email, 'name': name, 'password': secrets.token_urlsafe(36)}) + '\n')


def command(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def owned_base():
    if BASE.is_symlink() or not BASE.is_dir() or (BASE / 'deployment-owner').is_symlink() or (BASE / 'deployment-owner').read_text().strip() != DEPLOYMENT_OWNER:
        raise ValueError('Dedicated deployment ownership marker required')
    if BASE.stat().st_uid != os.getuid() or stat.S_IMODE(BASE.stat().st_mode) != 0o700:
        raise ValueError('Dedicated base must be owned and mode0700')


def preflight():
    if platform.system() != 'Linux' or platform.machine() != 'x86_64' or os.geteuid() != 0:
        raise ValueError('Target must be an authorized root Linux x86_64 host')
    if EXPECTED_PUBLIC_IP:
        addresses = command(['ip', '-j', 'address', 'show'], capture_output=True, text=True)
        if not any(entry.get('local') == EXPECTED_PUBLIC_IP for iface in json.loads(addresses.stdout) for entry in iface.get('addr_info', [])):
            raise ValueError('Host identity does not match ' + EXPECTED_PUBLIC_IP)
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 4880))
    if shutil.disk_usage('/opt').free < 12 * 1024**3:
        raise ValueError('Need at least 12 GiB free for image, data and backup')
    memory = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
    if int(memory['MemAvailable'].split()[0]) < 3500 * 1024:
        raise ValueError('Need at least 3500 MiB available')
    command(['docker', 'info', '--format', '{{.Architecture}}'], stdout=subprocess.DEVNULL)
    command(['docker', 'compose', 'version'])
    command(['nginx', '-t'])
    import urllib.request
    with urllib.request.urlopen('http://127.0.0.1:4875/api/health', timeout=8) as response:
        if json.load(response).get('database') != 'ready':
            raise ValueError('Existing Anywhere database is not ready')
    print('Host identity, private port4880, capacity, Docker, nginx and core health passed')


def prepare(args):
    preflight()
    owned_base()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}', args.release):
        raise ValueError('Invalid dedicated release name')
    if not isinstance(args.owner_id, str) or not 0 < len(args.owner_id) <= 256 or any(ord(c) < 32 for c in args.owner_id):
        raise ValueError('Invalid owner identifier')
    client = json.loads(private_read(args.client_file))
    token = client.get('token')
    if not isinstance(token, str) or not token or any(c.isspace() for c in token):
        raise ValueError('Existing protected client JSON must contain a token')
    schemas = schema_read(args.schemas_file)
    json.loads(schemas)
    pipe = Path(args.pipe_file).read_bytes()
    compile(pipe, str(args.pipe_file), 'exec')
    for name in ('private', 'data', 'backups', 'releases'):
        directory = BASE / name
        if directory.is_symlink():
            raise ValueError('Dedicated directory must not be a symlink')
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.stat().st_uid != os.getuid() or stat.S_IMODE(directory.stat().st_mode) != 0o700:
            raise ValueError('Dedicated directories must be owned and mode0700')
    credentials(BASE / 'private', args.admin_email, args.admin_name)
    mapping_path = BASE / 'private/anywhere.json'
    mapping = {
        'base_url': 'http://127.0.0.1:4875', 'token': token,
        'owner_id': args.owner_id, 'openwebui_user_id': str(uuid.UUID(int=0)),
        'schemas_path': '/run/anywhere/schemas.json', 'data_dir': '/app/backend/data/anywhere', 'timeout_seconds': 3600,
    }
    if mapping_path.exists() or mapping_path.is_symlink():
        old = json.loads(private_read(mapping_path))
        if any(old.get(key) != value for key, value in mapping.items() if key != 'openwebui_user_id'):
            raise ValueError('Existing Anywhere mapping differs; inspect explicitly')
    else:
        private_create(mapping_path, json.dumps(mapping) + '\n')
    schema_path = BASE / 'private/schemas.json'
    if schema_path.exists() or schema_path.is_symlink():
        if schema_read(schema_path) != schemas:
            raise ValueError('Existing schema differs; stop and inspect before replacement')
    else:
        private_create(schema_path, schemas.decode())
    release = BASE / 'releases' / args.release
    files = {name: (SOURCE / name).read_bytes() for name in ('compose.yaml', 'nginx.conf', 'host.py', 'provision.py', 'operations.py')}
    files.update({'schemas.json': schemas, 'anywhere_pipe.py': pipe})
    if release.exists() or release.is_symlink():
        if release.is_symlink() or any((release / name).is_symlink() or not (release / name).is_file() or (release / name).read_bytes() != data for name, data in files.items()):
            raise ValueError('Release contains different bytes; use a fresh release name')
    else:
        release.mkdir(mode=0o700)
        for name, data in files.items():
            (release / name).write_bytes(data)
        checksums = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
        (release / 'source-sha256.json').write_text(json.dumps(checksums, sort_keys=True, indent=2) + '\n')
    current = BASE / 'current'
    if current.exists() or current.is_symlink():
        if not current.is_symlink() or current.resolve() != release.resolve():
            raise ValueError('Current release already selected; no implicit switch')
    else:
        current.symlink_to(release)
    print(f'Prepared {release}; private credentials preserved')


def seed_cache(_args):
    """Copy the official embedded cache before bind-mounting an empty data directory."""
    owned_base()
    service = json.loads((BASE / 'current/compose.yaml').read_text())['services']['openwebui']
    image = service['image']
    # No network, no service startup and no provider invocation. This also fails
    # admission if jsonschema is absent; never install packages at runtime.
    checks = "import importlib.metadata as m; assert m.version('aiohttp')=='3.14.5'; assert m.version('pydantic')=='2.13.4'; assert m.version('jsonschema')=='4.26.0'"
    command(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'python', image, '-I', '-c', checks])
    target = BASE / 'data/cache'
    if target.exists() or target.is_symlink():
        if target.is_symlink() or not (target / 'whisper/models').is_dir() or not any((target / 'whisper/models').rglob('model.bin')):
            raise ValueError('Existing data cache is incomplete; inspect rather than overwrite')
        return
    name = 'openwebui-cache-' + secrets.token_hex(8)
    command(['docker', 'create', '--name', name, '--network', 'none', image], stdout=subprocess.DEVNULL)
    try:
        command(['docker', 'cp', name + ':/app/backend/data/cache', str(target)])
        if not (target / 'whisper/models').is_dir() or not any((target / 'whisper/models').rglob('model.bin')):
            raise ValueError('Pinned standard image base Whisper cache missing')
    except BaseException:
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        raise
    finally:
        command(['docker', 'rm', name], stdout=subprocess.DEVNULL)
    print('Official embedded cache seeded; pinned Python dependencies verified')


def ingress(args):
    if os.geteuid() != 0 or platform.system() != 'Linux':
        raise ValueError('Ingress requires authorized target root')
    import urllib.request
    with urllib.request.urlopen('http://127.0.0.1:4880/api/config', timeout=10) as response:
        config = json.load(response)
    if config.get('onboarding') or config.get('features', {}).get('enable_signup') is not False:
        raise ValueError('Bootstrap admin and disable signup before ingress')
    available, enabled = NGINX_AVAILABLE, NGINX_ENABLED
    bootstrap = f'''server {{
    listen 80;
    server_name {HOSTNAME};
    location ^~ /.well-known/acme-challenge/ {{ root /var/www/certbot; }}
    location / {{ return 503; }}
}}
'''
    full = (SOURCE / 'nginx.conf').read_text()
    if available.is_symlink() or (available.exists() and available.read_text() not in (bootstrap, full)):
        raise ValueError('Existing dedicated nginx site differs')
    if enabled.is_symlink() and enabled.resolve() != available:
        raise ValueError('Dedicated enabled site points elsewhere')
    if enabled.exists() and not enabled.is_symlink():
        raise ValueError('Dedicated enabled site is not a symlink')
    hook = '#!/bin/sh\nset -eu\nif [ "${RENEWED_LINEAGE:-}" = "/etc/letsencrypt/live/' + SITE + '" ]; then\n    /usr/sbin/nginx -t\n    /bin/systemctl reload nginx\nfi\n'
    if RENEW_HOOK.is_symlink() or (RENEW_HOOK.exists() and RENEW_HOOK.read_text() != hook):
        raise ValueError('Dedicated certificate renewal hook differs')
    previous = available.read_bytes() if available.exists() else None
    was_enabled = enabled.is_symlink()
    had_hook = RENEW_HOOK.exists()
    try:
        available.write_text(full if CERTIFICATE.exists() else bootstrap)
        if not was_enabled:
            enabled.symlink_to(available)
        command(['nginx', '-t'])
        command(['systemctl', 'reload', 'nginx'])
        if not CERTIFICATE.exists():
            email = ['--email', args.acme_email] if args.acme_email else ['--register-unsafely-without-email']
            command(['certbot', 'certonly', '--webroot', '-w', '/var/www/certbot', '--cert-name', SITE, '-d', HOSTNAME, '--non-interactive', '--agree-tos', *email])
        available.write_text(full)
        command(['nginx', '-t'])
        command(['systemctl', 'reload', 'nginx'])
        if not had_hook:
            RENEW_HOOK.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(RENEW_HOOK, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755)
            with os.fdopen(fd, 'w') as stream:
                stream.write(hook)
    except BaseException:
        if previous is None:
            available.unlink(missing_ok=True)
        else:
            available.write_bytes(previous)
        if not was_enabled:
            enabled.unlink(missing_ok=True)
        if not had_hook:
            RENEW_HOOK.unlink(missing_ok=True)
        command(['nginx', '-t'])
        command(['systemctl', 'reload', 'nginx'])
        raise
    print(f'Dedicated HTTPS ingress and renewal hook installed for {HOSTNAME}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    commands.add_parser('preflight')
    setup = commands.add_parser('prepare')
    for field in ('release', 'client-file', 'owner-id', 'schemas-file', 'pipe-file'):
        setup.add_argument('--' + field, required=True)
    setup.add_argument('--admin-email', default='owner@openwebui.local')
    setup.add_argument('--admin-name', default='Owner')
    commands.add_parser('seed-cache')
    commands.add_parser('ingress').add_argument('--acme-email')
    args = parser.parse_args()
    try:
        {'preflight': lambda _: preflight(), 'prepare': prepare, 'seed-cache': seed_cache, 'ingress': ingress}[args.operation](args)
    except (ValueError, OSError, subprocess.CalledProcessError):
        print('Host operation failed; inspect prerequisites and retained command status without printing private files', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
