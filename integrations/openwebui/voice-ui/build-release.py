#!/usr/bin/env python3
"""Package an already built official v0.12.4 frontend; never execute remotely.

Local operations (Python standard library only):
  python3 -I build-release.py --build-dir SOURCE/build --output-dir NEW_DIRECTORY
  python3 -I build-release.py --emit-rollout-script reviewed-rollout.sh \
    --artifact-path /opt/openwebui/private/frontend.tar.gz --artifact-sha256 HASH \
    --management-request-id EXACT_ANYWHERE_TASK_REQUEST_ID

Upload the .b64.txt chunks as private Anywhere attachments. Optionally add an
attachment_id to each entry in chunks.json and pass --chunk-manifest that file
when generating the shell. Otherwise stage/reassemble the archive separately.
Inspect the generated shell before submitting it through the existing protected
Anywhere task transport. Generation performs no network or deployment actions.
The shell checks all queued/running Work through the native core's existing pg
module, excluding only its exact management request ID; takes the retained
operations.py stopped-service snapshot; activates atomically; and restores the
paired snapshot and original release if startup/config verification fails.
"""
import argparse
import base64
import copy
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request

IMAGE = 'ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1'
PYODIDE_SHA256 = '0fdb5ddc598f017c918564c9c4ba9c9b59a67af8cf51880d89fa3a5741002a60'
MAX_CHUNK = 6 * 1024 * 1024
MAX_UNPACKED = 1024 * 1024 * 1024
PROJECT = 'anywhere-openwebui'
BASE = Path('/opt/openwebui')


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def json_bytes(value):
    return (json.dumps(value, sort_keys=True, indent=2) + '\n').encode()


def safe_name(name):
    # Permit the standard ./ prefix produced by tar, but no internal aliases.
    while name.startswith('./'):
        name = name[2:]
    if not name or name.startswith('/') or '\\' in name or any(ord(c) < 32 for c in name):
        raise ValueError('Unsafe archive path')
    if any(part in ('', '.', '..') for part in name.split('/')):
        raise ValueError('Unsafe archive path')
    return PurePosixPath(name).as_posix()


def regular_files(root, *, skip_cache=False):
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        raise ValueError('Regular directory required')
    files = {}
    for path in sorted(root.rglob('*')):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Only regular files and directories are allowed')
        cached = re.fullmatch(r'([A-Za-z_][A-Za-z0-9_]*)\.cpython-[0-9]{2,3}(?:\.opt-[12])?\.pyc', path.name)
        if skip_cache and path.parent.name == '__pycache__' and cached:
            source = path.parent.parent / (cached[1] + '.py')
            if source.is_file() and not source.is_symlink():
                continue
        files[safe_name(path.relative_to(root).as_posix())] = path
    return files


def file_hashes(root, *, skip_cache=False, exclude=()):
    return {name: digest(path) for name, path in regular_files(root, skip_cache=skip_cache).items() if name not in exclude}


def package_build(build_dir, output_dir, *, chunk_bytes=MAX_CHUNK):
    if not isinstance(chunk_bytes, int) or not 0 < chunk_bytes <= MAX_CHUNK:
        raise ValueError('Chunks must contain 1 through 6 MiB compressed bytes')
    build, output = Path(build_dir), Path(output_dir)
    if output.resolve().is_relative_to(build.resolve()):
        raise ValueError('Output must be outside build directory')
    files = regular_files(build)
    files = {name: path for name, path in files.items() if name.split('/')[0] != 'pyodide' and not name.endswith('.map')}
    if 'index.html' not in files or 'frontend-sha256.json' in files:
        raise ValueError('Built index.html required; reserved manifest must not exist')
    checksums = {name: digest(path) for name, path in files.items()}
    manifest_bytes = json_bytes(checksums)
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    archive = output / 'frontend.tar.gz'
    with archive.open('xb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0, compresslevel=9) as zipped:
        with tarfile.open(fileobj=zipped, mode='w', format=tarfile.USTAR_FORMAT) as stream:
            for name in sorted([*files, 'frontend-sha256.json']):
                info = tarfile.TarInfo(name)
                info.mode, info.mtime, info.uid, info.gid = 0o644, 0, 0, 0
                if name == 'frontend-sha256.json':
                    info.size = len(manifest_bytes)
                    stream.addfile(info, io.BytesIO(manifest_bytes))
                else:
                    info.size = files[name].stat().st_size
                    with files[name].open('rb') as content:
                        stream.addfile(info, content)
    archive_hash = digest(archive)
    chunks = []
    with archive.open('rb') as stream:
        for index, data in enumerate(iter(lambda: stream.read(chunk_bytes), b'')):
            checksum = hashlib.sha256(data).hexdigest()
            name = f'frontend-{archive_hash[:16]}-{index:04d}-{checksum[:16]}.b64.txt'
            text = base64.b64encode(data)
            (output / name).write_bytes(text)
            chunks.append({'index': index, 'name': name, 'size': len(data), 'sha256': checksum,
                           'text_size': len(text), 'text_sha256': hashlib.sha256(text).hexdigest()})
    manifest = {'version': 1, 'source': {'tag': 'v0.12.4', 'commit': '33c1978'},
                'excluded': ['pyodide/**', '**/*.map'], 'files': checksums,
                'archive': {'name': archive.name, 'size': archive.stat().st_size, 'sha256': archive_hash},
                'official_pyodide': {'path': '/opt/openwebui/backups/official-pyodide-0124.tar.gz', 'sha256': PYODIDE_SHA256},
                'chunks': chunks}
    (output / 'chunks.json').write_bytes(json_bytes(manifest))
    return manifest


def validate_chunks(manifest):
    archive = manifest['archive']
    if not re.fullmatch('[0-9a-f]{64}', archive['sha256']) or not 0 < archive['size'] <= MAX_UNPACKED:
        raise ValueError('Invalid archive checksum or size')
    chunks = manifest['chunks']
    if not chunks or len(chunks) > 2048:
        raise ValueError('Bounded chunks required')
    names = set()
    for index, part in enumerate(chunks):
        name = safe_name(part['name'])
        if '/' in name or name in names or part['index'] != index or not 0 < part['size'] <= MAX_CHUNK:
            raise ValueError('Unique ordered bounded chunks required')
        names.add(name)
        if part['text_size'] != 4 * ((part['size'] + 2) // 3):
            raise ValueError('Invalid base64 size')
        if any(not re.fullmatch('[0-9a-f]{64}', part[key]) for key in ('sha256', 'text_sha256')):
            raise ValueError('Invalid chunk checksum')
    if sum(part['size'] for part in chunks) != archive['size']:
        raise ValueError('Archive size does not match chunks')


def reassemble(manifest, chunk_dir, destination):
    validate_chunks(manifest)
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise ValueError('Fresh archive destination required')
    stage = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stream:
            stage = Path(stream.name)
            for part in manifest['chunks']:
                path = Path(chunk_dir) / part['name']
                if path.is_symlink() or not path.is_file() or path.stat().st_size != part['text_size']:
                    raise ValueError('Chunk size or type mismatch')
                text = path.read_bytes()
                if hashlib.sha256(text).hexdigest() != part['text_sha256']:
                    raise ValueError('Chunk text checksum mismatch')
                data = base64.b64decode(text, validate=True)
                if len(data) != part['size'] or hashlib.sha256(data).hexdigest() != part['sha256']:
                    raise ValueError('Chunk content checksum mismatch')
                stream.write(data)
        if digest(stage) != manifest['archive']['sha256']:
            raise ValueError('Archive checksum mismatch')
        stage.rename(destination)
        stage = None
    finally:
        if stage is not None:
            stage.unlink(missing_ok=True)


def safe_extract(archive, destination):
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise ValueError('Fresh extraction destination required')
    stage = Path(tempfile.mkdtemp(prefix='.frontend-', dir=destination.parent))
    try:
        with tarfile.open(archive, 'r:gz') as stream:
            entries, seen, total = [], set(), 0
            for entry in stream:
                name = safe_name(entry.name.rstrip('/') if entry.isdir() else entry.name)
                if name in seen or not (entry.isfile() or entry.isdir()):
                    raise ValueError('Duplicate, link, or special archive entry')
                seen.add(name)
                total += entry.size
                if total > MAX_UNPACKED or len(seen) > 50000:
                    raise ValueError('Archive exceeds extraction bounds')
                entries.append((entry, name))
            for entry, name in entries:
                target = stage / name
                if entry.isdir():
                    target.mkdir(mode=0o755, parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                    with stream.extractfile(entry) as source, target.open('xb') as output:
                        shutil.copyfileobj(source, output)
                    target.chmod(0o644)
        stage.rename(destination)
        stage = None
    finally:
        if stage is not None:
            shutil.rmtree(stage)


def verify_frontend(frontend):
    expected = json.loads((Path(frontend) / 'frontend-sha256.json').read_bytes())
    if expected != file_hashes(frontend, exclude=('frontend-sha256.json',)):
        raise ValueError('Full frontend manifest checksum mismatch')


def write_source_manifest(release):
    (Path(release) / 'source-sha256.json').write_bytes(json_bytes(file_hashes(release, skip_cache=True, exclude=('source-sha256.json',))))


def prepare_release(previous, release, archive, archive_sha256, pyodide_archive, pyodide_sha256=PYODIDE_SHA256):
    previous, release = Path(previous), Path(release)
    files = regular_files(previous, skip_cache=True)
    expected = json.loads(files['source-sha256.json'].read_bytes())
    if expected != {name: digest(path) for name, path in files.items() if name != 'source-sha256.json'}:
        raise ValueError('Original release checksum mismatch')
    compose = json.loads(files['compose.yaml'].read_bytes())
    if set(compose.get('services', {})) != {'openwebui'}:
        raise ValueError('Single dedicated service required')
    service = compose['services']['openwebui']
    if service.get('image') != IMAGE or service.get('platform') != 'linux/amd64':
        raise ValueError('Original pinned image required')
    if any(mount.get('target') == '/app/build' for mount in service.get('volumes', [])):
        raise ValueError('Inspect existing frontend mount before replacing')
    for path, checksum in ((archive, archive_sha256), (pyodide_archive, pyodide_sha256)):
        if Path(path).is_symlink() or digest(path) != checksum:
            raise ValueError('Artifact checksum mismatch')
    if release.exists() or release.is_symlink():
        raise ValueError('Fresh immutable release required')
    stage = Path(tempfile.mkdtemp(prefix='.voice-release-', dir=release.parent))
    try:
        for name, path in files.items():
            target = stage / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            target.chmod(0o600)
        safe_extract(archive, stage / 'frontend')
        verify_frontend(stage / 'frontend')
        if (stage / 'frontend/pyodide').exists():
            raise ValueError('Transferred local Pyodide is forbidden')
        pyodide_stage = stage / '.official-pyodide'
        safe_extract(pyodide_archive, pyodide_stage)
        official_files = regular_files(pyodide_stage)
        if not official_files or any(not name.startswith('pyodide/') for name in official_files):
            raise ValueError('Official export must contain only pyodide/')
        shutil.move(str(pyodide_stage / 'pyodide'), str(stage / 'frontend/pyodide'))
        pyodide_stage.rmdir()
        frontend = stage / 'frontend'
        (frontend / 'frontend-sha256.json').write_bytes(json_bytes(file_hashes(frontend, exclude=('frontend-sha256.json',))))
        service['volumes'].append({'type': 'bind', 'source': '/opt/openwebui/current/frontend', 'target': '/app/build',
                                   'read_only': True, 'bind': {'create_host_path': False}})
        (stage / 'compose.yaml').write_bytes(json_bytes(compose))
        write_source_manifest(stage)
        stage.rename(release)
        stage = None
    finally:
        if stage is not None:
            shutil.rmtree(stage)
    return release


def private_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid() or info.st_size > 65536:
            raise ValueError('Protected current-user client file required')
        return json.load(stream)


def fetch_chunks(manifest, chunk_dir, client_file):
    validate_chunks(manifest)
    client = private_json(client_file)
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            raise ValueError('Attachment redirect refused')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    chunk_dir = Path(chunk_dir)
    chunk_dir.mkdir(mode=0o700, exist_ok=False)
    for part in manifest['chunks']:
        attachment = part['attachment_id']
        if not isinstance(attachment, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', attachment):
            raise ValueError('Explicit bounded attachment ID required')
        request = urllib.request.Request('http://127.0.0.1:4875/api/attachments/' + urllib.parse.quote(attachment, safe='') + '/file',
                                         headers={'Authorization': 'Bearer ' + client['token']})
        with opener.open(request, timeout=60) as response:
            data = response.read(part['text_size'] + 1)
        if len(data) != part['text_size'] or hashlib.sha256(data).hexdigest() != part['text_sha256']:
            raise ValueError('Downloaded attachment checksum mismatch')
        (chunk_dir / part['name']).write_bytes(data)


def assert_work_idle(management_request_id):
    """Query all Work rather than the API's latest-500 window; no state writes."""
    current = Path('/opt/anywhere/current').resolve(strict=True)
    nodes = []
    for process in Path('/proc').iterdir():
        if not process.name.isdigit():
            continue
        try:
            argv = (process / 'cmdline').read_bytes().split(b'\0')
            if len(argv) > 1 and argv[1].decode() == str(current / 'dist/interfaces/server.js'):
                nodes.append(str((process / 'exe').resolve(strict=True)))
        except (OSError, UnicodeError):
            continue
    if len(nodes) != 1:
        raise ValueError('Exact native Anywhere process required for idle verification')
    code = r"""
const fs=require('node:fs');const {createRequire}=require('node:module');
const requireCore=createRequire(process.cwd()+'/package.json');const pg=requireCore('pg');
const env={};for(const line of fs.readFileSync('/opt/anywhere/private/core.env','utf8').split('\n')){
 if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');if(i>0)env[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');}
(async()=>{const {schemaName}=await import(process.cwd()+'/dist/infrastructure/postgres/migrations.js');
 const schema=schemaName(env.ANYWHERE_DB_SCHEMA);const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL});
 try{const {rows}=await pool.query(`SELECT count(*) AS n FROM ${schema}.runs WHERE state IN ('queued','running') AND data->>'mode'='work' AND request_id<>$1`,[process.argv[1]]);
 if(Number(rows[0].n)!==0)throw new Error('Active Anywhere Work prevents rollout');}finally{await pool.end();}
})().catch(()=>{console.error('Work idle verification failed');process.exitCode=1;});
"""
    subprocess.run([nodes[0], '-e', code, management_request_id], cwd=current, check=True, timeout=30)


def compose_command(*arguments):
    return ['docker', 'compose', '-p', PROJECT, '-f', str(BASE / 'current/compose.yaml'), *arguments]


def verify_runtime(container, expected_config):
    service = expected_config['services']['openwebui']
    if container.get('Config', {}).get('Image') != IMAGE:
        raise ValueError('Running image differs')
    environment = dict(value.split('=', 1) for value in container['Config'].get('Env', []) if '=' in value)
    if any(environment.get(name) != str(value) for name, value in service.get('environment', {}).items()):
        raise ValueError('Running environment differs')
    mounts = {mount['Destination']: mount for mount in container.get('Mounts', [])}
    for expected in service.get('volumes', []):
        actual = mounts.get(expected['target'])
        if actual is None or Path(actual['Source']).resolve() != Path(expected['source']).resolve():
            raise ValueError('Running bind source differs')
        if actual['RW'] != (not expected.get('read_only', False)):
            raise ValueError('Running bind access differs')


def verify_public_config(config):
    features = config.get('features', {})
    if config.get('status') is not True or features.get('auth') is not True:
        raise ValueError('Authenticated application config required')
    if features.get('enable_login_form') is not False or features.get('enable_signup') is not False:
        raise ValueError('SSO login policy changed')
    if config.get('oauth', {}).get('providers') != {'oidc': 'Nexora'}:
        raise ValueError('Exact existing Nexora SSO provider required')


def wait_healthy(expected_config, *, attempts=150):
    # Capture resolved Compose only in memory; env_file contents are never printed.
    actual = json.loads(subprocess.check_output(compose_command('config', '--format', 'json', '--no-env-resolution'), stderr=subprocess.PIPE, timeout=30))
    service = actual['services']['openwebui']
    expected_environment = expected_config['services']['openwebui'].get('environment', {})
    resolved_environment = service.get('environment', {})
    # Compose may expand retained env_file keys even with --no-env-resolution.
    # Verify every declared policy; additional protected env_file entries are
    # checked by the running container and must never be printed here.
    if service['image'] != IMAGE or any(resolved_environment.get(name) != value for name, value in expected_environment.items()):
        raise ValueError('Resolved image or environment differs')
    for _ in range(attempts):
        container = subprocess.check_output(compose_command('ps', '-q', 'openwebui'), text=True).strip()
        if container:
            inspected = json.loads(subprocess.check_output(['docker', 'inspect', container], timeout=15))[0]
            verify_runtime(inspected, expected_config)
            state = inspected['State']
            if state.get('Health', {}).get('Status') == 'healthy':
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open('http://127.0.0.1:4880/health', timeout=5) as response:
                    if json.load(response).get('status') is not True:
                        raise ValueError('Health response rejected')
                with opener.open('http://127.0.0.1:4880/api/config', timeout=5) as response:
                    verify_public_config(json.load(response))
                return
            if state.get('Status') in ('dead', 'exited') or state.get('Health', {}).get('Status') == 'unhealthy':
                raise ValueError('New service failed startup')
        time.sleep(2)
    raise ValueError('Bounded startup health deadline exceeded')


def rollout(archive, archive_sha256, *, manifest=None, client_file='/opt/openwebui/private/owner-client.json', management_request_id=''):
    """Only the explicitly generated shell calls this; the local CLI never does."""
    import fcntl
    os.umask(0o077)
    lock = os.open(BASE / 'private/voice-modes-20261029.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if (BASE / 'deployment-owner').read_text().strip() != 'openwebui-anywhere-20261028':
        raise ValueError('Dedicated deployment marker required')
    previous = BASE / 'releases/nexora-sso-20261029'
    if not (BASE / 'current').is_symlink() or (BASE / 'current').resolve(strict=True) != previous:
        raise ValueError('Expected retained SSO release required')
    for name in ('operations.py', 'sso.py', 'compose.yaml'):
        if (previous / name).is_symlink() or not (previous / name).is_file():
            raise ValueError('Retained reviewed helpers required')
    archive = Path(archive)
    if manifest is not None:
        if manifest['archive']['sha256'] != archive_sha256:
            raise ValueError('Transport/archive checksum disagreement')
        fetch_chunks(manifest, archive.with_name('voice-chunks-20261029'), client_file)
        reassemble(manifest, archive.with_name('voice-chunks-20261029'), archive)
    release = prepare_release(previous, BASE / 'releases/voice-modes-20261029', archive, archive_sha256,
                              BASE / 'backups/official-pyodide-0124.tar.gz')
    new_config = json.loads((release / 'compose.yaml').read_bytes())
    old_config = json.loads((previous / 'compose.yaml').read_bytes())
    if old_config['services']['openwebui']['environment'].get('ENABLE_PASSWORD_AUTH') != 'false':
        raise ValueError('Existing SSO-only policy required')
    # Validate the exact new file before stopping; never print resolved secrets.
    check = ['docker', 'compose', '-p', PROJECT, '-f', str(release / 'compose.yaml'), 'config', '--quiet']
    subprocess.run(check, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert_work_idle(management_request_id)
    snapshot = BASE / 'backups/pre-voice-modes-20261029'
    if snapshot.exists() or snapshot.is_symlink():
        raise ValueError('Inspect previously attempted rollout; never retry blindly')
    snapshot_done = False
    try:
        subprocess.run(compose_command('stop', 'openwebui'), check=True)
        assert_work_idle(management_request_id)
        subprocess.run(['python3', '-I', str(previous / 'operations.py'), 'snapshot', str(snapshot)], check=True)
        snapshot_done = True
        temporary = BASE / 'current.voice-modes-20261029'
        temporary.symlink_to(release)
        temporary.replace(BASE / 'current')
        subprocess.run(compose_command('up', '-d', '--force-recreate', '--no-build', '--pull', 'never'), check=True)
        wait_healthy(new_config)
    except BaseException:
        subprocess.run(compose_command('stop', 'openwebui'), check=True)
        if snapshot_done:
            subprocess.run(['python3', '-I', str(previous / 'operations.py'), 'restore', str(snapshot)], check=True)
        subprocess.run(compose_command('up', '-d', '--force-recreate', '--no-build', '--pull', 'never'), check=True)
        wait_healthy(old_config)
        raise
    print(json.dumps({'release': str(release), 'snapshot': str(snapshot), 'image': IMAGE, 'health': 'healthy'}))


def emit_rollout_script(destination, artifact_path, artifact_sha256, *, manifest=None, management_request_id='', client_file='/opt/openwebui/private/owner-client.json'):
    if not re.fullmatch('[0-9a-f]{64}', artifact_sha256) or not Path(artifact_path).is_absolute():
        raise ValueError('Absolute staged artifact and SHA-256 required')
    if manifest is not None:
        validate_chunks(manifest)
        if manifest['archive']['sha256'] != artifact_sha256:
            raise ValueError('Transport/archive checksum disagreement')
        for part in manifest['chunks']:
            if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', part.get('attachment_id', '')):
                raise ValueError('Uploaded attachment IDs required in chunk manifest')
    encoded = base64.b64encode(gzip.compress(Path(__file__).read_bytes(), mtime=0)).decode()
    invocation = {'archive': artifact_path, 'archive_sha256': artifact_sha256, 'manifest': manifest,
                  'client_file': client_file, 'management_request_id': management_request_id}
    script = ("#!/bin/bash\nset -euo pipefail\numask 077\npython3 -I - <<'VOICE_RELEASE_PY'\n"
              "import base64,gzip,json\nnamespace={'__name__':'voice_release_tool'}\n"
              f"exec(compile(gzip.decompress(base64.b64decode({encoded!r})), '<reviewed-voice-release>', 'exec'),namespace)\n"
              f"namespace['rollout'](**json.loads({json.dumps(invocation)!r}))\nVOICE_RELEASE_PY\n")
    with Path(destination).open('x') as stream:
        stream.write(script)
    return Path(destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-dir', type=Path)
    parser.add_argument('--output-dir', type=Path)
    parser.add_argument('--chunk-bytes', type=int, default=MAX_CHUNK)
    parser.add_argument('--emit-rollout-script', type=Path)
    parser.add_argument('--artifact-path')
    parser.add_argument('--artifact-sha256')
    parser.add_argument('--chunk-manifest', type=Path)
    parser.add_argument('--management-request-id', default='')
    parser.add_argument('--client-file', default='/opt/openwebui/private/owner-client.json')
    args = parser.parse_args()
    if args.emit_rollout_script:
        if not args.artifact_path or not args.artifact_sha256:
            parser.error('--artifact-path and --artifact-sha256 are required')
        manifest = json.loads(args.chunk_manifest.read_bytes()) if args.chunk_manifest else None
        path = emit_rollout_script(args.emit_rollout_script, args.artifact_path, args.artifact_sha256,
                                   manifest=manifest, management_request_id=args.management_request_id, client_file=args.client_file)
        print(json.dumps({'script': str(path), 'sha256': digest(path)}))
    else:
        if args.build_dir is None or args.output_dir is None:
            parser.error('--build-dir and --output-dir are required')
        print(json.dumps(package_build(args.build_dir, args.output_dir, chunk_bytes=args.chunk_bytes)))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
        print('Release packaging failed: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
