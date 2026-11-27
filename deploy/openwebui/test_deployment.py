"""Hermetic contract tests: mock only HTTP transport and Docker process boundaries."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def canonical_schema_bytes():
    """The generated schemas, padded with JSON whitespace past the 64 KiB credential cap."""
    raw = (HERE.parent.parent / "contracts/schemas.json").read_bytes()
    return raw + b" " * max(0, 65537 - len(raw))


class DeploymentContracts(unittest.TestCase):
    def test_compose_is_single_pinned_private_service(self):
        compose = json.loads((HERE / "compose.yaml").read_text())
        self.assertEqual(set(compose["services"]), {"openwebui"})
        service = compose["services"]["openwebui"]
        self.assertEqual(service["image"], "ghcr.io/open-webui/open-webui:v0.12.4@sha256:c5354e4a8e83ae6e0c75521c494e7ca0e66ccd88421dcd625d618518cab181f1")
        self.assertEqual(service["network_mode"], "host")
        self.assertEqual(service["platform"], "linux/amd64")
        self.assertNotIn("ports", service)
        env = service["environment"]
        self.assertEqual((env["HOST"], env["PORT"]), ("127.0.0.1", "4880"))
        for key in ("ENABLE_SIGNUP", "ENABLE_OLLAMA_API", "ENABLE_OPENAI_API", "ENABLE_DIRECT_CONNECTIONS", "ENABLE_DIRECT_INTEGRATIONS", "ENABLE_TITLE_GENERATION", "ENABLE_TAGS_GENERATION", "ENABLE_FOLLOW_UP_GENERATION", "ENABLE_SEARCH_QUERY_GENERATION", "ENABLE_RETRIEVAL_QUERY_GENERATION", "ENABLE_AUTOCOMPLETE_GENERATION", "AUDIO_REALTIME_ENABLED", "ENABLE_PERSISTENT_CONFIG"):
            self.assertEqual(env[key], "false", key)
        self.assertEqual(env["WHISPER_MODEL"], "base")
        self.assertEqual(env["AUDIO_STT_ENGINE"], "")
        self.assertEqual(env["AUDIO_TTS_ENGINE"], "")
        self.assertEqual(env['CORS_ALLOW_ORIGIN'], '${WEBUI_URL:-https://openwebui.example.com}')
        self.assertEqual(env['ENABLE_VOICE_MODE_PROMPT'], 'false')
        self.assertEqual(env['ENABLE_PIP_INSTALL_FRONTMATTER_REQUIREMENTS'], 'false')
        self.assertEqual(service['pids_limit'], 512)
        self.assertNotIn("WEBUI_NAME", env)
        self.assertEqual(service["restart"], "unless-stopped")
        self.assertTrue(all(key in service for key in ("mem_limit", "cpus", "pids_limit", "logging", "healthcheck")))
        self.assertEqual(len(service["volumes"]), 3)
        source = (HERE / 'host.py').read_text()
        self.assertIn('seed_cache', source)
        self.assertIn(':/app/backend/data/cache', source)
        self.assertIn("m.version('jsonschema')=='4.26.0'", source)
        for volume in service["volumes"]:
            self.assertNotIn("docker.sock", volume["source"])
            self.assertNotIn("magpie", volume["source"])
            self.assertFalse(volume["bind"]["create_host_path"])
        self.assertEqual(service["env_file"][0]["format"], "raw")

    def test_nginx_has_streaming_websocket_and_separate_certificate(self):
        conf = (HERE / "nginx.conf").read_text()
        for required in ("proxy_buffering off", "proxy_cache off", "proxy_set_header Upgrade $http_upgrade", "proxy_set_header Connection $openwebui_connection_upgrade", "proxy_set_header Authorization $http_authorization", "proxy_read_timeout 3700s", "127.0.0.1:4880", "/etc/letsencrypt/live/openwebui-anywhere/", "/.well-known/acme-challenge/"):
            self.assertIn(required, conf)

    def test_private_files_reject_symlinks_and_public_permissions(self):
        provision = load("provision")
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "secret.json"
            file.write_text('{"token":"sensitive"}')
            file.chmod(0o644)
            with self.assertRaises(ValueError):
                provision.read_private(file)
            file.chmod(0o600)
            self.assertEqual(provision.read_private(file), {"token": "sensitive"})
            link = Path(directory) / "link"
            link.symlink_to(file)
            with self.assertRaises((ValueError, OSError)):
                provision.read_private(link)

    def test_transport_does_not_redirect_or_leak_http_body(self):
        provision = load("provision")
        error = HTTPError("http://127.0.0.1:4880/api/test", 403, "Forbidden", {}, io.BytesIO(b"SECRET response"))
        with patch.object(provision.API, "open", side_effect=error):
            with self.assertRaises(provision.APIError) as raised:
                provision.API().request("GET", "/api/test")
        self.assertNotIn("SECRET", str(raised.exception))
        self.assertEqual(raised.exception.status, 403)
        with self.assertRaises(ValueError):
            provision.API("http://example.com")
        self.assertIsNone(provision.NoRedirect().redirect_request(None, None, 302, "", {}, "http://example.com"))

    def test_provision_is_scoped_and_idempotent_and_does_not_repeat_mutations(self):
        provision = load("provision")
        calls = []
        function = None
        configured = False
        models = {"data": [{"id": "anywhere.discuss"}, {"id": "anywhere.work"}]}

        def request(api, method, path, payload=None):
            nonlocal function, configured
            calls.append((method, path, payload))
            if path == "/api/config":
                return {"version": "0.12.4", "onboarding": not configured, "features": {"enable_signup": False}}
            if path == "/api/v1/auths/signup":
                configured = True
                return {"id": "owui-user", "role": "admin", "token": "private-jwt"}
            if path == "/api/v1/auths/signin":
                return {"id": "owui-user", "role": "admin", "token": "private-jwt"}
            if path == "/api/v1/functions/list":
                return [] if function is None else [function]
            if path == "/api/v1/functions/create":
                function = dict(payload, is_active=False)
                return function
            if path == "/api/v1/functions/id/anywhere":
                return function
            if path.endswith("/toggle"):
                function["is_active"] = not function["is_active"]
                return function
            if path == "/api/models":
                return models
            raise AssertionError((method, path))

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "private").mkdir(mode=0o700)
            for name, value in (("admin.json", {"email": "owner@example.com", "password": "private-password", "name": "Owner"}), ("anywhere.json", {})):
                file = root / "private" / name
                file.write_text(json.dumps(value))
                file.chmod(0o600)
            source = root / "pipe.py"
            source.write_text("class Pipe: pass\n")
            template = root / "owner.json"
            template.write_text(json.dumps({"base_url": "http://127.0.0.1:4875", "token": "existing-token", "owner_id": "owner", "schemas_path": "/run/anywhere/schemas.json", "data_dir": "/app/backend/data/anywhere", "timeout_seconds": 300}))
            template.chmod(0o600)
            inode = (root / "private/anywhere.json").stat().st_ino
            with patch.object(provision.API, "request", request):
                first = provision.provision(root, source, template)
                second = provision.provision(root, source, template)
            self.assertEqual(first, second)
            self.assertEqual(first["models"], ["anywhere.discuss", "anywhere.work"])
            self.assertEqual((root / "private/anywhere.json").stat().st_ino, inode, "file bind mount must retain its inode")
            mapping = json.loads((root / "private/anywhere.json").read_text())
            self.assertEqual(mapping["openwebui_user_id"], "owui-user")
            self.assertEqual(mapping["token"], "existing-token")
            mutations = [(method, path) for method, path, payload in calls if method == "POST"]
            self.assertEqual(mutations.count(("POST", "/api/v1/functions/create")), 1)
            self.assertEqual(mutations.count(("POST", "/api/v1/functions/id/anywhere/toggle")), 1)
            self.assertFalse(any("/sync" in path or "/valves" in path for _, path, _ in calls))
            self.assertEqual(stat.S_IMODE((root / "private/anywhere.json").stat().st_mode), 0o600)

    def test_existing_foreign_function_is_never_overwritten(self):
        provision = load("provision")
        with patch.object(provision.API, "request", return_value={"id": "anywhere", "meta": {}, "content": "foreign"}):
            with self.assertRaises(ValueError):
                provision.upsert_pipe(provision.API(), "class Pipe: pass")

    def test_nginx_security_and_streaming_headers_share_effective_scope(self):
        import re
        conf = (HERE / 'nginx.conf').read_text()
        # nginx inherits add_header from a parent only if the child declares none.
        # Inspect the effective context for the HTTPS proxy and the server's errors.
        contexts = [[]]
        proxy = None
        for raw in conf.splitlines():
            line = raw.split('#', 1)[0].strip()
            if line.endswith('{'):
                contexts.append([])
            elif line == '}':
                contexts.pop()
            elif line.startswith('add_header '):
                contexts[-1].append(line)
            elif line.startswith('proxy_pass '):
                proxy = list(contexts)
        self.assertIsNotNone(proxy)
        headers = next(scope for scope in reversed(proxy) if scope)
        names = [re.split(r'\s+', header)[1] for header in headers]
        self.assertEqual(set(names), {'X-Accel-Buffering', 'X-Content-Type-Options', 'Referrer-Policy', 'Strict-Transport-Security'})
        self.assertEqual(len(names), 4)
        self.assertTrue(all(header.endswith(' always;') for header in headers))
        server_headers = next(scope for scope in reversed(proxy[:-1]) if scope)
        self.assertEqual(server_headers, headers)

    @unittest.skipUnless(shutil.which('nginx') and shutil.which('openssl'), 'local nginx and openssl required for HTTPS response verification')
    def test_nginx_real_https_success_and_error_keep_all_headers(self):
        import socket
        import ssl
        import subprocess
        import threading
        import urllib.request
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                self.send_response(503 if self.path == '/failure' else 200)
                self.send_header('Content-Length', '2')
                self.end_headers()
                self.wfile.write(b'ok')

        upstream = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        worker = threading.Thread(target=upstream.serve_forever, daemon=True)
        worker.start()
        process = None
        try:
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                cert, key = root / 'cert.pem', root / 'key.pem'
                subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(cert), '-days', '1', '-subj', '/CN=localhost'], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                with socket.socket() as listener:
                    listener.bind(('127.0.0.1', 0))
                    https_port = listener.getsockname()[1]
                conf = (HERE / 'nginx.conf').read_text()
                conf = conf.replace('    listen 80;', '    listen unix:' + str(root / 'http.sock') + ';')
                conf = conf.replace('    listen 443 ssl;', f'    listen 127.0.0.1:{https_port} ssl;')
                conf = conf.replace('/etc/letsencrypt/live/openwebui-anywhere/fullchain.pem', str(cert))
                conf = conf.replace('/etc/letsencrypt/live/openwebui-anywhere/privkey.pem', str(key))
                conf = conf.replace('127.0.0.1:4880', f'127.0.0.1:{upstream.server_port}')
                config = root / 'nginx.conf'
                config.write_text(f'worker_processes 1;\npid "{root / "nginx.pid"}";\nerror_log stderr error;\nevents {{ worker_connections 64; }}\nhttp {{ access_log off;\n{conf}\n}}\n')
                process = subprocess.Popen(['nginx', '-p', str(root) + '/', '-c', str(config), '-g', 'daemon off;'], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                # Retry only local read-only readiness; no production service is used.
                import time
                for _ in range(100):
                    if process.poll() is not None:
                        self.fail('Isolated nginx startup failed: ' + process.stderr.read().decode())
                    try:
                        with socket.create_connection(('127.0.0.1', https_port), timeout=0.1):
                            break
                    except OSError:
                        time.sleep(0.01)
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ssl._create_unverified_context()))
                for path, status in (('/', 200), ('/failure', 503)):
                    try:
                        response = opener.open(f'https://127.0.0.1:{https_port}{path}', timeout=3)
                    except HTTPError as error:
                        response = error
                    with response:
                        self.assertEqual(response.status, status)
                        self.assertEqual(response.read(), b'ok')
                        for name, value in (('X-Content-Type-Options', 'nosniff'), ('Referrer-Policy', 'same-origin'), ('Strict-Transport-Security', 'max-age=31536000'), ('X-Accel-Buffering', 'no')):
                            self.assertEqual(response.headers.get_all(name), [value], path)
        finally:
            if process is not None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
                process.stderr.close()
            upstream.shutdown()
            upstream.server_close()
            worker.join()

    def test_sqlite_backup_closes_real_connections_before_return_and_failure_cleanup(self):
        import sqlite3
        operations = load('operations')
        real_connect = sqlite3.connect
        for fails in (False, True):
            with self.subTest(fails=fails), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source, destination = root / 'source.db', root / 'snapshot.db'
                if fails:
                    source.write_bytes(b'not a SQLite database')
                else:
                    initial = real_connect(source)
                    try:
                        initial.execute('PRAGMA journal_mode=WAL')
                        initial.execute('CREATE TABLE retained (value TEXT)')
                        initial.execute("INSERT INTO retained VALUES ('retained content')")
                        initial.commit()
                    finally:
                        initial.close()
                connections = []
                def retain_connections(*args, **kwargs):
                    connection = real_connect(*args, **kwargs)
                    connections.append(connection)
                    return connection
                try:
                    with patch.object(operations.sqlite3, 'connect', retain_connections):
                        if fails:
                            with self.assertRaises(sqlite3.DatabaseError):
                                operations.sqlite_backup(source, destination)
                        else:
                            operations.sqlite_backup(source, destination)
                    self.assertEqual(len(connections), 2)
                    for connection in connections:
                        with self.assertRaises(sqlite3.DatabaseError) as closed:
                            connection.execute('SELECT 1')
                        self.assertIsInstance(closed.exception, sqlite3.ProgrammingError, 'Connection must be closed even after backup failure')
                    self.assertFalse(Path(str(destination) + '-wal').exists())
                    self.assertFalse(Path(str(destination) + '-shm').exists())
                    if fails:
                        self.assertFalse(destination.exists())
                    else:
                        restored = real_connect(destination)
                        try:
                            self.assertEqual(restored.execute('SELECT value FROM retained').fetchall(), [('retained content',)])
                        finally:
                            restored.close()
                finally:
                    for connection in connections:
                        connection.close()

    def test_sqlite_backup_captures_wal_and_restore_requires_stopped(self):
        import sqlite3
        operations = load("operations")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "data").mkdir()
            database = root / "data/webui.db"
            connection = sqlite3.connect(database)
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("CREATE TABLE items (name TEXT)")
            connection.execute("INSERT INTO items VALUES ('retained WAL row')")
            connection.commit()
            destination = root / "snapshot.db"
            operations.sqlite_backup(database, destination)
            with sqlite3.connect(destination) as backup:
                self.assertEqual(backup.execute("SELECT name FROM items").fetchall(), [("retained WAL row",)])
            connection.close()
            with patch.object(operations, "container_running", return_value=True):
                with self.assertRaises(ValueError):
                    operations.assert_stopped()


class SnapshotContracts(unittest.TestCase):
    def state_tree(self, base):
        import sqlite3
        base.chmod(0o700)
        for name in ('data/anywhere', 'private', 'backups', 'releases/original'):
            (base / name).mkdir(mode=0o700, parents=True)
        (base / 'current').symlink_to(base / 'releases/original')
        (base / 'private/anywhere.json').write_text('{"owner_id":"retained"}')
        for path in (base / 'data/webui.db', base / 'data/anywhere/mappings.sqlite3'):
            with sqlite3.connect(path) as db:
                db.execute('CREATE TABLE content(value TEXT)')
                db.execute("INSERT INTO content VALUES ('retained')")

    def test_snapshot_materializes_huggingface_cache_links_and_restores_verified_bytes(self):
        import hashlib
        operations = load('operations')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            self.state_tree(base)
            model = Path('data/cache/whisper/models/models--base/snapshots/revision/model.bin')
            blob = base / 'data/cache/whisper/models/models--base/blobs/hash'
            blob.parent.mkdir(parents=True)
            blob.write_bytes(b'verified model bytes')
            link = base / model
            link.parent.mkdir(parents=True)
            link.symlink_to('../../blobs/hash')
            snapshot = base / 'backups/snapshot'
            with patch.object(operations, 'container_running', return_value=False):
                operations.snapshot(snapshot, base)
                self.assertFalse((snapshot / model).is_symlink())
                self.assertEqual((snapshot / model).read_bytes(), b'verified model bytes')
                self.assertEqual(stat.S_IMODE((snapshot / model).stat().st_mode), 0o600)
                manifest = json.loads((snapshot / 'snapshot.json').read_text())
                self.assertEqual(manifest['files'][str(model)], hashlib.sha256(b'verified model bytes').hexdigest())
                (snapshot / model).write_bytes(b'tampered')
                with self.assertRaisesRegex(ValueError, 'checksum'):
                    operations.restore(snapshot, base)
                (snapshot / model).write_bytes(b'verified model bytes')
                blob.write_bytes(b'changed live model')
                quarantine = operations.restore(snapshot, base)
            self.assertFalse((base / model).is_symlink())
            self.assertEqual((base / model).read_bytes(), b'verified model bytes')
            self.assertTrue((quarantine / model).is_symlink())
            self.assertEqual((quarantine / model).read_bytes(), b'changed live model')

    def test_snapshot_materializes_absolute_and_chained_cache_internal_file_links(self):
        operations = load('operations')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            self.state_tree(base)
            cache = base / 'data/cache'
            cache.mkdir()
            blob = cache / 'blob'
            blob.write_bytes(b'model bytes')
            (cache / 'absolute').symlink_to(blob)
            (cache / 'chained').symlink_to('absolute')
            snapshot = base / 'backups/snapshot'
            with patch.object(operations, 'container_running', return_value=False):
                operations.snapshot(snapshot, base)
            for name in ('absolute', 'chained'):
                self.assertFalse((snapshot / 'data/cache' / name).is_symlink())
                self.assertEqual((snapshot / 'data/cache' / name).read_bytes(), b'model bytes')

    def test_snapshot_rejects_unsafe_links_without_retaining_partial_snapshot(self):
        operations = load('operations')
        for kind in ('outside-cache', 'absolute-outside', 'traversal', 'directory', 'broken', 'loop', 'private', 'uploads', 'cache-root', 'through-outside'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory:
                base = Path(directory)
                self.state_tree(base)
                cache = base / 'data/cache'
                cache.mkdir()
                (cache / 'blob').write_bytes(b'cached')
                link = cache / 'model.bin'
                if kind == 'outside-cache':
                    link.symlink_to('../../private/anywhere.json')
                elif kind == 'absolute-outside':
                    link.symlink_to(base / 'private/anywhere.json')
                elif kind == 'traversal':
                    link.symlink_to('../../data/cache/blob')
                elif kind == 'directory':
                    (cache / 'folder').mkdir()
                    link.symlink_to('folder')
                elif kind == 'broken':
                    link.symlink_to('missing')
                elif kind == 'loop':
                    link.symlink_to('model.bin')
                elif kind in ('private', 'uploads'):
                    link = base / ('private/link' if kind == 'private' else 'data/uploads/link')
                    link.parent.mkdir(exist_ok=True)
                    link.symlink_to(cache / 'blob')
                elif kind == 'cache-root':
                    cache.rename(base / 'moved-cache')
                    cache.symlink_to(base / 'moved-cache')
                else:
                    (base / 'outside').mkdir()
                    (base / 'outside/back').symlink_to(cache)
                    link.symlink_to('../../outside/back/blob')
                snapshot = base / 'backups/snapshot'
                with patch.object(operations, 'container_running', return_value=False):
                    with self.assertRaises(ValueError):
                        operations.snapshot(snapshot, base)
                self.assertFalse(snapshot.exists())
                self.assertEqual(list((base / 'backups').iterdir()), [])

    def test_snapshot_and_restore_keep_config_and_both_databases_together(self):
        import sqlite3
        operations = load('operations')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            base.chmod(0o700)
            for name in ('data/anywhere', 'private', 'backups', 'releases/original'):
                (base / name).mkdir(mode=0o700, parents=True)
            (base / 'current').symlink_to(base / 'releases/original')
            (base / 'private/anywhere.json').write_text('{"owner_id":"retained"}')
            (base / 'private/anywhere.json').chmod(0o600)
            for path in (base / 'data/webui.db', base / 'data/anywhere/mappings.sqlite3'):
                with sqlite3.connect(path) as db:
                    db.execute('PRAGMA journal_mode=WAL')
                    db.execute('CREATE TABLE content(value TEXT)')
                    db.execute("INSERT INTO content VALUES ('retained')")
            snapshot = base / 'backups/snapshot'
            with patch.object(operations, 'container_running', return_value=False):
                operations.snapshot(snapshot, base)
                (base / 'private/anywhere.json').write_text('{"owner_id":"changed"}')
                with sqlite3.connect(base / 'data/webui.db') as db:
                    db.execute("UPDATE content SET value='changed'")
                quarantine = operations.restore(snapshot, base)
            self.assertEqual(json.loads((base / 'private/anywhere.json').read_text()), {'owner_id': 'retained'})
            for path in (base / 'data/webui.db', base / 'data/anywhere/mappings.sqlite3'):
                with sqlite3.connect(path) as db:
                    self.assertEqual(db.execute('SELECT value FROM content').fetchall(), [('retained',)])
            self.assertEqual(json.loads((quarantine / 'private/anywhere.json').read_text()), {'owner_id': 'changed'})
            self.assertEqual(stat.S_IMODE(snapshot.stat().st_mode), 0o700)
            for path in snapshot.rglob('*'):
                if path.is_file():
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)


class HostContracts(unittest.TestCase):
    def test_prepare_accepts_local_owner_and_stages_one_canonical_schema(self):
        from types import SimpleNamespace
        host = load('host')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = root / 'service'
            base.mkdir(mode=0o700)
            (base / 'deployment-owner').write_text('openwebui-anywhere-1\n')
            client = root / 'client.json'
            client.write_text(json.dumps({'token': 'private-owner-token'}))
            client.chmod(0o600)
            schemas = root / 'schemas.json'
            schemas.write_bytes(canonical_schema_bytes())
            self.assertGreater(schemas.stat().st_size, 65536)
            pipe = root / 'anywhere_pipe.py'
            pipe.write_text('class Pipe: pass\n')
            args = SimpleNamespace(release='test-release', client_file=client, owner_id='local-owner', schemas_file=schemas, pipe_file=pipe, admin_email='owner@openwebui.local', admin_name='Owner')
            with patch.object(host, 'BASE', base), patch.object(host, 'preflight'):
                host.prepare(args)
                host.prepare(args)
            mapping = json.loads((base / 'private/anywhere.json').read_text())
            self.assertEqual(mapping['owner_id'], 'local-owner')
            self.assertEqual(sorted(mapping), ['base_url', 'data_dir', 'openwebui_user_id', 'owner_id', 'schemas_path', 'timeout_seconds', 'token'])
            self.assertEqual(mapping['schemas_path'], '/run/anywhere/schemas.json')
            self.assertEqual((base / 'private/schemas.json').read_bytes(), schemas.read_bytes())
            self.assertTrue((base / 'current').is_symlink())

    def test_prepare_cli_has_no_project_flag(self):
        host = load('host')
        flags = ['--release', 'r', '--client-file', 'c', '--owner-id', 'o', '--schemas-file', 's', '--pipe-file', 'p']
        with patch.object(host, 'prepare') as prepare, patch.object(sys, 'argv', ['host.py', 'prepare', *flags]):
            self.assertEqual(host.main(), 0)
            self.assertFalse(hasattr(prepare.call_args.args[0], 'project_id'))
        with patch.object(sys, 'argv', ['host.py', 'prepare', *flags, '--project-id', 'p']), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                host.main()

    def test_schema_reader_has_separate_bounded_regular_file_contract(self):
        host = load('host')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            schema = root / 'schemas.json'
            schema.write_bytes(canonical_schema_bytes())
            schema.chmod(0o600)
            self.assertEqual(host.schema_read(schema), schema.read_bytes())
            with self.assertRaises(ValueError):
                host.private_read(schema)
            link = root / 'linked-schema'
            link.symlink_to(schema)
            with self.assertRaises((ValueError, OSError)):
                host.schema_read(link)
            schema.write_bytes(b' ' * (1024 * 1024 + 1))
            with self.assertRaises(ValueError):
                host.schema_read(schema)
            with self.assertRaises((ValueError, OSError)):
                host.schema_read(root)

    def test_seed_cache_verifies_embedded_whisper_on_every_run(self):
        host = load('host')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            (base / 'current').mkdir()
            (base / 'current/compose.yaml').write_bytes((HERE / 'compose.yaml').read_bytes())
            (base / 'data/cache/whisper/models').mkdir(parents=True)
            with patch.object(host, 'BASE', base), patch.object(host, 'owned_base'), patch.object(host, 'command'):
                with self.assertRaises(ValueError):
                    host.seed_cache(None)

    def test_ingress_rollback_restores_prior_site_and_absent_enabled_link(self):
        from types import SimpleNamespace
        host = load('host')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            available, enabled, cert, hook = [root / name for name in ('available', 'enabled', 'cert', 'hook')]
            full = (HERE / 'nginx.conf').read_text()
            available.write_text(full)
            attempts = []
            def command(args, **kwargs):
                attempts.append(args)
                if args[:2] == ['certbot', 'certonly']:
                    raise RuntimeError('certificate seam failure')
            response = io.BytesIO(json.dumps({'onboarding': False, 'features': {'enable_signup': False}}).encode())
            with patch.object(host, 'NGINX_AVAILABLE', available), patch.object(host, 'NGINX_ENABLED', enabled), patch.object(host, 'CERTIFICATE', cert), patch.object(host, 'RENEW_HOOK', hook), patch.object(host.os, 'geteuid', return_value=0), patch.object(host.platform, 'system', return_value='Linux'), patch.object(host, 'command', command), patch('urllib.request.urlopen', return_value=response):
                with self.assertRaises(RuntimeError):
                    host.ingress(SimpleNamespace(acme_email=None))
            self.assertEqual(available.read_text(), full)
            self.assertFalse(enabled.is_symlink())
            certbot = next(args for args in attempts if args[0] == 'certbot')
            self.assertIn('--register-unsafely-without-email', certbot)
            self.assertFalse(hook.exists())


class ProvisionTCPContracts(unittest.TestCase):
    def test_real_http_bootstrap_owned_update_and_private_session(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        provision = load('provision')
        state = {'users': False, 'function': None, 'calls': []}
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                self.route()
            def do_POST(self):
                self.route()
            def route(self):
                size = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(size)) if size else None
                state['calls'].append((self.command, self.path, body))
                if self.path == '/api/config':
                    value = {'version': '0.12.4', 'onboarding': not state['users'], 'features': {'enable_signup': False}}
                elif self.path in ('/api/v1/auths/signup', '/api/v1/auths/signin'):
                    state['users'] = True
                    value = {'id': 'single-owner', 'role': 'admin', 'token': 'protected-session'}
                else:
                    if self.headers.get('Authorization') != 'Bearer protected-session':
                        self.send_error(401)
                        return
                    if self.path == '/api/v1/functions/list':
                        value = [] if state['function'] is None else [state['function']]
                    elif self.path == '/api/v1/functions/id/anywhere':
                        value = state['function']
                    elif self.path in ('/api/v1/functions/create', '/api/v1/functions/id/anywhere/update'):
                        state['function'] = dict(body, is_active=False)
                        value = state['function']
                    elif self.path.endswith('/toggle'):
                        state['function']['is_active'] = not state['function']['is_active']
                        value = state['function']
                    elif self.path == '/api/models':
                        value = {'data': [{'id': 'anywhere.discuss'}, {'id': 'anywhere.work'}]}
                    else:
                        self.send_error(404)
                        return
                raw = json.dumps(value).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / 'private').mkdir(mode=0o700)
                provision.write_private(root / 'private/admin.json', {'email': 'owner@openwebui.local', 'password': 'private-test-password', 'name': 'Owner'})
                provision.write_private(root / 'private/anywhere.json', {'owner_id': 'local-owner', 'token': 'private-anywhere-token'})
                pipe = root / 'anywhere_pipe.py'
                pipe.write_text('class Pipe: pass\n')
                inode = (root / 'private/anywhere.json').stat().st_ino
                api = provision.API(f'http://127.0.0.1:{server.server_port}')
                self.assertEqual(provision.provision(root, pipe, api=api)['models'], ['anywhere.discuss', 'anywhere.work'])
                provision.provision(root, pipe, api=api)
                pipe.write_text('class Pipe: name = "Updated"\n')
                provision.provision(root, pipe, api=api)
                self.assertEqual(state['function']['content'], pipe.read_text())
                self.assertTrue(state['function']['is_active'])
                self.assertEqual((root / 'private/anywhere.json').stat().st_ino, inode)
                session = provision.read_private(root / 'private/session.json')
                self.assertEqual(session['token'], 'protected-session')
                mutations = [path for method, path, _ in state['calls'] if method == 'POST']
                self.assertEqual(mutations.count('/api/v1/auths/signup'), 1)
                self.assertEqual(mutations.count('/api/v1/functions/create'), 1)
                self.assertEqual(mutations.count('/api/v1/functions/id/anywhere/update'), 1)
                self.assertFalse(any('/sync' in path or '/valves' in path for _, path, _ in state['calls']))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
