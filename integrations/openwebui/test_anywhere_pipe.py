"""Real Pipe logic, SQLite persistence and HTTP/SSE at a controlled network seam."""
import asyncio
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unittest
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

from aiohttp import web

HERE = Path(__file__).resolve().parent
SOURCE = HERE / 'anywhere_pipe.py'
SCHEMAS = HERE.parent.parent / 'contracts/schemas.json'
TOKEN = 'private-owner-bearer-for-controlled-http-tests'
STAMP = '2026-10-28T00:00:00.000Z'


def load_pipe():
    if not SOURCE.exists():
        raise AssertionError('Open WebUI Anywhere Pipe has not been implemented')
    spec = importlib.util.spec_from_file_location('anywhere_pipe_test', SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.Pipe()


class FakeFiles:
    """Open WebUI file records at the Function seam; bytes stay real files on disk."""

    def __init__(self, records):
        self.records = records

    async def record(self, file_id):
        value = self.records.get(file_id)
        if isinstance(value, Exception):
            raise value
        return value

    async def local(self, path):
        return path


class PipeHTTPTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.requests = []
        self.resources = []
        self.runs = []
        self.behavior = 'complete'
        self.resource_behavior = 'normal'
        self.principal_behavior = 'normal'
        self.cancel_behavior = 'cancelled'
        self.submitted = asyncio.Event()
        self.streaming = asyncio.Event()
        self.disconnected = asyncio.Event()
        self.release = asyncio.Event()
        self.events = []
        self.attachments = []
        self.upload_headers = []
        self.upload_behavior = 'normal'
        self.files = {}
        # The core accepts 10 MiB uploads; aiohttp's own default request cap is 1 MiB.
        app = web.Application(client_max_size=16 * 1024 * 1024)
        app.router.add_route('*', '/{path:.*}', self.route)
        self.runner = web.AppRunner(app, shutdown_timeout=0.1)
        await self.runner.setup()
        site = web.TCPSite(self.runner, '127.0.0.1', 0)
        await site.start()
        self.origin = f'http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}'
        self.config = {
            'base_url': self.origin, 'token': TOKEN, 'owner_id': 'owner-one',
            'openwebui_user_id': 'web-user-one',
            'schemas_path': str(SCHEMAS), 'data_dir': str(self.root / 'data'),
            'timeout_seconds': 3,
        }
        self.config_path = self.root / 'config.json'
        self.write_config()
        self.env = patch.dict(os.environ, {'ANYWHERE_OPENWEBUI_CONFIG': str(self.config_path)})
        self.env.start()
        self.pipe = None

    def write_config(self):
        self.config_path.write_text(json.dumps(self.config))
        self.config_path.chmod(0o600)

    async def asyncTearDown(self):
        self.release.set()
        self.env.stop()
        await self.runner.cleanup()
        self.tmp.cleanup()

    def make_pipe(self):
        pipe = load_pipe()
        pipe.files = FakeFiles(self.files)
        return pipe

    def add_file(self, file_id, name, data, content_type='', user_id='web-user-one'):
        path = self.root / ('upload-' + file_id)
        path.write_bytes(data)
        self.files[file_id] = {'user_id': user_id, 'name': name, 'content_type': content_type, 'path': str(path)}
        return {'type': 'file', 'id': file_id, 'name': name, 'url': '/api/v1/files/' + file_id, 'status': 'uploaded'}

    def with_files(self, args, *items):
        args['__metadata__']['user_message']['files'] = list(items)
        return args

    def args(self, text='first question', uid='user-message-1', aid='assistant-message-1', parent=None, mode='discuss'):
        message = {'id': uid, 'role': 'user', 'content': text, 'parentId': parent, 'childrenIds': [aid]}
        return {
            'body': {'model': 'anywhere.' + mode, 'messages': [{'role': 'system', 'content': 'do not forward'}, {'role': 'user', 'content': 'mutated RAG prompt'}]},
            '__user__': {'id': 'web-user-one', 'role': 'admin'},
            '__chat_id__': 'chat-one', '__message_id__': aid,
            '__metadata__': {'user_message_id': uid, 'user_message': message},
            '__event_emitter__': self.emit,
        }

    async def emit(self, value):
        self.events.append(value)

    def run_value(self, payload):
        return dict(payload, id='run-' + str(len(self.runs) + 1), ownerId='owner-one',
                    output='', state='queued', createdAt=STAMP, updatedAt=STAMP)

    def resource_value(self, payload):
        return dict(payload, id='thread-' + str(len(self.resources) + 1), ownerId='owner-one',
                    revision=1, createdAt=STAMP, updatedAt=STAMP)

    async def route(self, request):
        payload = await request.json() if request.can_read_body and request.content_type == 'application/json' else None
        self.requests.append((request.method, request.path_qs, payload, request.headers.get('Authorization')))
        if request.path == '/redirect-target':
            return web.json_response({'leaked': True})
        if request.headers.get('Authorization') != 'Bearer ' + TOKEN:
            return web.json_response({'error': {'code': 'UNAUTHORIZED', 'message': 'bad token'}}, status=401)
        if request.path == '/api/me':
            if self.behavior == 'redirect':
                raise web.HTTPTemporaryRedirect('/redirect-target')
            return web.json_response({'ownerId': 'foreign' if self.principal_behavior == 'foreign' else 'owner-one', 'subjectId': 'owner-one', 'admin': self.behavior != 'scoped' and self.principal_behavior != 'non-admin'})
        if request.path == '/api/resources' and request.method == 'GET':
            return web.json_response(self.resources)
        if request.path == '/api/resources' and request.method == 'POST':
            if 'parentId' in payload:
                return web.json_response({'error': {'code': 'INVALID_PARENT', 'message': 'threads have no parent'}}, status=400)
            value = self.resource_value(payload)
            if self.resource_behavior != 'drop-before':
                self.resources.append(value)
            if self.resource_behavior.startswith('drop'):
                request.transport.close()
                return web.Response()
            return web.json_response(value, status=201)
        if request.path == '/api/attachments' and request.method == 'POST':
            # Parse the raw multipart bytes as the core's Web formData() sees them, without decoding helpers.
            raw = await request.read()
            boundary = request.headers['Content-Type'].split('boundary=')[1].strip('"').encode()
            parts = {}
            for part in raw.split(b'--' + boundary)[1:-1]:
                head, body = part[2:-2].split(b'\r\n\r\n', 1)
                fields = dict(line.split(b': ', 1) for line in head.split(b'\r\n'))
                disposition = fields[b'Content-Disposition']
                name = re.search(rb' name="([^"]*)"', disposition).group(1).decode()
                filename = re.search(rb'filename="([^"]*)"', disposition)
                parts[name] = (body, filename and filename.group(1).decode(), fields.get(b'Content-Type', b'').decode(), disposition)
            self.upload_headers.append(parts['file'][3])
            data, filename, mime = parts['file'][:3]
            value = {'id': 'attachment-' + str(len(self.attachments) + 1), 'ownerId': 'owner-one', 'threadId': parts['threadId'][0].decode(),
                     'name': filename, 'mimeType': mime, 'size': len(data),
                     'sha256': hashlib.sha256(data).hexdigest(), 'createdAt': STAMP,
                     **({'extraction': 'text', 'text': data.decode()} if mime.startswith('text/') else {'extraction': 'unsupported'})}
            if self.upload_behavior == 'reject':
                return web.json_response({'error': {'code': 'ATTACHMENT_SIZE', 'message': TOKEN}}, status=413)
            self.attachments.append(value)
            if self.upload_behavior == 'drop':
                request.transport.close()
                return web.Response()
            if self.upload_behavior == 'wrong-sha':
                value = dict(value, sha256='0' * 64)
            return web.json_response(value, status=201)
        if request.path == '/api/runs' and request.method == 'POST':
            if 'projectId' in payload:
                return web.json_response({'error': {'code': 'INVALID_INPUT', 'message': 'unknown field'}}, status=400)
            value = self.run_value(payload)
            if self.behavior != 'run-drop-before':
                if self.behavior == 'post-drop-after-500':
                    self.runs.extend(dict(value, id=f'older-{i}', requestId=f'older-{i}') for i in range(500))
                self.runs.append(value)
            self.submitted.set()
            if self.behavior == 'post-wait':
                await self.release.wait()
            if self.behavior in ('post-drop', 'post-drop-after-500', 'run-drop-before'):
                request.transport.close()
                return web.Response()
            if self.behavior == 'post-redirect':
                return web.Response(status=307, headers={'Location': '/redirect-target'})
            if self.behavior == 'post-chunked':
                response = web.StreamResponse(headers={'Content-Type': 'application/json'})
                await response.prepare(request)
                raw = json.dumps(value).encode()
                await response.write(raw[:10])
                await asyncio.sleep(0.02)
                await response.write(raw[10:])
                await response.write_eof()
                return response
            if self.behavior == 'post-invalid':
                return web.json_response({'id': value['id']}, status=202)
            if self.behavior == 'post-error':
                return web.json_response({'error': {'code': TOKEN, 'message': TOKEN}}, status=503)
            return web.json_response(value, status=202)
        if request.path == '/api/runs' and request.method == 'GET':
            # Canonical server filters the authenticated owner's thread/request
            # before its oldest-first LIMIT 500, including uncertain POST lookup.
            values = [run for run in self.runs if run['ownerId'] == 'owner-one']
            for key in ('threadId', 'requestId'):
                if key in request.query:
                    values = [run for run in values if run[key] == request.query[key]]
            return web.json_response(values[:500])
        for run in self.runs:
            if request.path == '/api/runs/' + run['id'] + '/cancel':
                run['state'] = self.cancel_behavior
                if self.cancel_behavior == 'completed':
                    run['output'] = 'answer for ' + run['input']
                return web.json_response(run)
            if request.path == '/api/runs/' + run['id'] + '/events':
                response = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
                await response.prepare(request)
                self.streaming.set()
                try:
                    await response.write(('event: state\ndata: ' + json.dumps(run) + '\n\n').encode())
                    if self.behavior == 'wait':
                        while not self.release.is_set():
                            await asyncio.sleep(0.02)
                            await response.write(b': heartbeat\n\n')
                    if self.behavior == 'sse-error':
                        await response.write(('event: error\ndata: ' + json.dumps({'error': {'code': TOKEN, 'message': TOKEN}}) + '\n\n').encode())
                    elif self.behavior == 'bad-schema':
                        await response.write(b'event: state\ndata: {"state":"completed"}\n\n')
                    elif self.behavior in ('wrong-run', 'wrong-thread'):
                        bad = dict(run, state='completed', output='wrong')
                        bad['id' if self.behavior == 'wrong-run' else 'threadId'] = 'foreign'
                        await response.write(('event: state\ndata: ' + json.dumps(bad) + '\n\n').encode())
                    elif self.behavior == 'failed':
                        run.update(state='failed', error=TOKEN)
                        await response.write(('event: state\ndata: ' + json.dumps(run) + '\n\n').encode())
                    elif self.behavior != 'eof':
                        run.update(state='completed', output='answer for ' + run['input'])
                        await response.write(('event: heartbeat\ndata: {}\n\nevent: state\ndata: ' + json.dumps(run) + '\n\n').encode())
                    await response.write_eof()
                except (ConnectionResetError, RuntimeError):
                    self.disconnected.set()
                return response
            if request.path == '/api/runs/' + run['id']:
                return web.json_response(run)
        return web.json_response({'error': {'code': 'NOT_FOUND', 'message': TOKEN}}, status=404)

    def mutations(self, path):
        return [x for x in self.requests if x[0] == 'POST' and x[1] == path]

    async def test_manifolds_latest_raw_turn_and_durable_thread(self):
        pipe = self.make_pipe()
        self.assertEqual([x['id'] for x in pipe.pipes()], ['discuss', 'work'])
        first = self.args()
        first['body'].update(user={'id': 'intruder'}, threadId='forged', targetId='native')
        self.assertEqual(await pipe.pipe(**first), 'answer for first question')
        second = self.args('next', 'user-message-2', 'assistant-message-2', 'assistant-message-1', 'work')
        self.assertEqual(await self.make_pipe().pipe(**second), 'answer for next')
        self.assertEqual(len(self.resources), 1)
        self.assertEqual([(x['input'], x['mode'], x['threadId']) for x in self.runs], [('first question', 'discuss', 'thread-1'), ('next', 'work', 'thread-1')])
        self.assertTrue(all('targetId' not in x for x in self.runs))
        self.assertTrue(all(x[3] == 'Bearer ' + TOKEN for x in self.requests))
        self.assertTrue(all(x['type'] == 'status' for x in self.events))
        self.assertNotIn(TOKEN, json.dumps(self.events))

    async def test_thread_and_run_bodies_carry_no_project_or_parent(self):
        self.assertEqual(await self.make_pipe().pipe(**self.args()), 'answer for first question')
        thread = self.mutations('/api/resources')[0][2]
        self.assertEqual(sorted(thread), ['capabilities', 'config', 'enabled', 'kind', 'name'])
        self.assertEqual(thread['kind'], 'thread')
        self.assertEqual(sorted(self.mutations('/api/runs')[0][2]), ['input', 'mode', 'requestId', 'threadId'])
        self.assertFalse(any(r[0] == 'GET' and r[1].startswith('/api/resources/') for r in self.requests))

    async def test_retired_project_config_key_fails_closed_before_http(self):
        self.config['project_id'] = 'project-one'
        self.write_config()
        self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(self.requests, [])

    async def test_unknown_injected_user_fails_before_http(self):
        args = self.args()
        args['__user__'] = {'id': 'other', 'role': 'admin'}
        args['body']['user'] = {'id': 'web-user-one'}
        result = await self.make_pipe().pipe(**args)
        self.assertIn('ACCESS_DENIED', result)
        self.assertEqual(self.requests, [])

    async def test_auxiliary_tasks_never_execute_work(self):
        pipe = self.make_pipe()
        for task in ['title_generation', 'tags_generation', 'follow_up_generation', 'unknown']:
            args = self.args(mode='work')
            args['__task__'] = task
            self.assertIsInstance(await pipe.pipe(**args), str)
        self.assertEqual(self.requests, [])

    async def test_missing_stable_identity_and_unsupported_messages_fail_before_http(self):
        for change in ['chat', 'assistant', 'user', 'parent', 'files', 'children', 'regen', 'long']:
            args = self.args(mode='work')
            if change == 'chat': args['__chat_id__'] = None
            if change == 'assistant': args['__message_id__'] = None
            if change == 'user': args['__metadata__']['user_message_id'] = None
            if change == 'parent': args['__metadata__']['user_message'].pop('parentId')
            if change == 'files': args['__metadata__']['user_message']['files'] = [{'id': 'file'}]
            if change == 'children': args['__metadata__']['user_message']['childrenIds'].append('sibling')
            if change == 'regen': args['__metadata__']['regeneration_message_id'] = 'previous'
            if change == 'long': args['__metadata__']['user_message']['content'] = 'a' * 100001
            self.assertIn('Anywhere', await self.make_pipe().pipe(**args), change)
        self.assertEqual(self.requests, [])

    async def test_durable_duplicate_returns_same_answer_and_changed_payload_rejects(self):
        args = self.args(mode='work')
        first = await self.make_pipe().pipe(**args)
        self.assertEqual(first, 'answer for first question')
        self.assertEqual(await self.make_pipe().pipe(**args), first)
        changed = self.args('changed', mode='work')
        self.assertIn('REQUEST_CONFLICT', await self.make_pipe().pipe(**changed))
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_attached_file_uploads_once_into_the_thread_and_its_run_selects_it(self):
        name = 'Everything about Interview 面试.md'
        args = self.with_files(self.args('准备跟我mock 面试'), self.add_file('file-1', name, '# 面试\n'.encode()))
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for 准备跟我mock 面试')
        self.assertEqual([(a['name'], a['mimeType'], a['threadId']) for a in self.attachments], [(name, 'text/markdown', 'thread-1')])
        # The filename crosses multipart as raw UTF-8: a percent-quoted name would be stored verbatim by the core.
        self.assertIn(('filename="' + name + '"').encode(), self.upload_headers[0])
        self.assertEqual(self.mutations('/api/runs')[0][2]['attachmentIds'], ['attachment-1'])
        self.assertLess(self.requests.index(self.mutations('/api/attachments')[0]), self.requests.index(self.mutations('/api/runs')[0]))
        # A duplicate delivery returns the durable answer without another upload or run.
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for 准备跟我mock 面试')
        # Later turns carry no files of their own and must not upload the earlier one again.
        second = self.args('first mock question please', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        # Open WebUI 0.12.4 add_file_context prefixes the earlier file-bearing turn in the replayed history.
        block = '<attached_files>\n<file type="file" id="file-1" url="file-1" content_type="text/markdown" name="' + name + '"/>\n</attached_files>\n\n'
        second['body']['messages'] = [{'role': 'system', 'content': 'do not forward'}, {'role': 'user', 'content': block + '准备跟我mock 面试'},
                                      {'role': 'assistant', 'content': 'answer for 准备跟我mock 面试'}, {'role': 'user', 'content': 'mutated RAG prompt'}]
        edited = {**second, 'body': copy.deepcopy(second['body'])}
        edited['body']['messages'][1]['content'] = block + 'edited earlier turn'
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**edited))
        # Open WebUI's edit screen can remove an earlier turn's file in place; its block then disappears.
        removed = {**second, 'body': copy.deepcopy(second['body'])}
        removed['body']['messages'][1]['content'] = '准备跟我mock 面试'
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**removed))
        forged = {**second, 'body': copy.deepcopy(second['body'])}
        forged['body']['messages'][1]['content'] = '<attached_files>\nanything I typed\n</attached_files>\n\n准备跟我mock 面试'
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**forged))
        swapped = {**second, 'body': copy.deepcopy(second['body'])}
        swapped['body']['messages'][1]['content'] = block.replace('id="file-1"', 'id="file-2"') + '准备跟我mock 面试'
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**swapped))
        self.assertEqual(await self.make_pipe().pipe(**second), 'answer for first mock question please')
        self.assertEqual(len(self.mutations('/api/attachments')), 1)
        self.assertEqual(len(self.mutations('/api/runs')), 2)
        self.assertNotIn('attachmentIds', self.mutations('/api/runs')[1][2])

    async def test_existing_state_without_turn_files_gains_the_column(self):
        (self.root / 'data').mkdir(mode=0o700)
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            db.execute('CREATE TABLE turns (chat TEXT NOT NULL, user TEXT NOT NULL, assistant TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT, run TEXT, state TEXT NOT NULL, result TEXT, PRIMARY KEY(chat,user), UNIQUE(chat,assistant))')
        (self.root / 'data/mappings.sqlite3').chmod(0o600)
        args = self.with_files(self.args('read this'), self.add_file('file-1', 'a.md', b'# a'))
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for read this')
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            self.assertEqual(db.execute('SELECT files FROM turns').fetchall(), [('["file-1"]',)])

    async def test_image_turn_history_parts_are_matched_without_the_file_block(self):
        args = self.with_files(self.args('describe this'), self.add_file('file-1', 'shot.png', b'\x89PNG\r\n\x1a\n' + b'x' * 8, 'image/png'))
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for describe this')
        second = self.args('and now?', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        block = '<attached_files>\n<file type="file" id="file-1" url="file-1" content_type="image/png" name="shot.png"/>\n</attached_files>\n\n'
        parts = [{'type': 'text', 'text': block}, {'type': 'text', 'text': 'describe this'}, {'type': 'image_url', 'image_url': {'url': 'file-1'}}]
        second['body']['messages'] = [{'role': 'user', 'content': parts}, {'role': 'assistant', 'content': 'answer for describe this'}, {'role': 'user', 'content': 'and now?'}]
        edited = {**second, 'body': copy.deepcopy(second['body'])}
        edited['body']['messages'][0]['content'][1]['text'] = 'something else'
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**edited))
        self.assertEqual(await self.make_pipe().pipe(**second), 'answer for and now?')

    async def test_unusable_attachments_fail_before_any_http(self):
        cases = {
            'foreign': lambda: [self.add_file('f', 'a.md', b'x', user_id='someone-else')],
            'missing': lambda: [{'type': 'file', 'id': 'absent'}],
            'type': lambda: [self.add_file('f', 'setup.exe', b'MZ', 'application/octet-stream')],
            'kind': lambda: [{'type': 'collection', 'id': 'knowledge'}],
            'empty': lambda: [self.add_file('f', 'a.txt', b'', 'text/plain')],
            'quote': lambda: [self.add_file('f', 'a"b.md', b'x')],
            'count': lambda: [self.add_file('f' + str(i), str(i) + '.md', b'x') for i in range(9)],
            # Names aiohttp refuses or the core contract rejects; one bad file stops every upload.
            'control': lambda: [self.add_file('ok', 'ok.md', b'x'), self.add_file('f', 'notes\x1b.md', b'x')],
            'delete': lambda: [self.add_file('f', 'a\x7f.md', b'x')],
            'newline': lambda: [self.add_file('f', 'a\nb.md', b'x')],
            'backslash': lambda: [self.add_file('f', 'a\\b.md', b'x')],
            'dots': lambda: [self.add_file('f', '..', b'x', 'text/plain')],
            # The core's multipart parser decodes these escapes, so the stored name would differ.
            'escape': lambda: [self.add_file('f', 'a%22b.md', b'x')],
            # Python's '$' matches before a final newline; the core's formData drops a leading BOM;
            # the core counts UTF-16 code units for maxLength.
            'trailing-newline': lambda: [self.add_file('f', 'notes.md\n', b'x', 'text/markdown')],
            'bom': lambda: [self.add_file('f', '\ufeffnotes.md', b'x')],
            'utf16-length': lambda: [self.add_file('f', '面' * 150 + '😀' * 44 + '.md', b'x')],
            'lookup': lambda: [self.files.__setitem__('f', RuntimeError(TOKEN)) or {'type': 'file', 'id': 'f'}],
        }
        for change, items in cases.items():
            self.files.clear()
            args = self.with_files(self.args(uid='user-' + change, aid='assistant-' + change), *items())
            args['__chat_id__'] = 'chat-' + change
            result = await self.make_pipe().pipe(**args)
            self.assertIn('ATTACHMENT', result, change)
            self.assertNotIn(TOKEN, result, change)
        self.assertEqual(self.requests, [])

    async def test_large_text_file_upload_response_is_accepted(self):
        data = b'line of a long interview guide\n' * (9 * 1024 * 1024 // 31)
        args = self.with_files(self.args(), self.add_file('file-1', 'guide.md', data))
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertEqual(self.attachments[0]['size'], len(data))

    async def test_uncertain_upload_never_repeats_and_never_runs(self):
        self.upload_behavior = 'drop'
        args = self.with_files(self.args(), self.add_file('file-1', 'a.md', b'# a'))
        self.assertIn('ATTACHMENT_UNKNOWN_NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**args))
        self.upload_behavior = 'normal'
        self.assertIn('ATTACHMENT_UNKNOWN_NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**args))
        self.assertEqual(len(self.mutations('/api/attachments')), 1)
        self.assertEqual(self.mutations('/api/runs'), [])

    async def test_mismatched_upload_response_is_unknown_and_never_runs(self):
        self.upload_behavior = 'wrong-sha'
        args = self.with_files(self.args(), self.add_file('file-1', 'a.md', b'# a'))
        self.assertIn('ATTACHMENT_UNKNOWN_NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**args))
        self.assertEqual(self.mutations('/api/runs'), [])

    async def test_rejected_upload_reports_a_fixed_code_without_upstream_body(self):
        self.upload_behavior = 'reject'
        args = self.with_files(self.args(), self.add_file('file-1', 'a.md', b'# a'))
        result = await self.make_pipe().pipe(**args)
        self.assertIn('ATTACHMENT_REJECTED_NEW_CHAT_REQUIRED', result)
        self.assertNotIn(TOKEN, result)
        self.assertIn('ATTACHMENT_REJECTED_NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**args))
        self.assertEqual(len(self.mutations('/api/attachments')), 1)
        self.assertEqual(self.mutations('/api/runs'), [])

    async def test_same_message_with_different_files_conflicts(self):
        first = self.with_files(self.args(), self.add_file('file-1', 'a.md', b'# a'))
        self.assertEqual(await self.make_pipe().pipe(**first), 'answer for first question')
        changed = self.with_files(self.args(), self.add_file('file-2', 'b.md', b'# b'))
        self.assertIn('REQUEST_CONFLICT', await self.make_pipe().pipe(**changed))
        self.assertIn('REQUEST_CONFLICT', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(len(self.mutations('/api/attachments')), 1)

    async def test_regenerate_edit_branch_and_nonempty_new_chat_reject_before_mutations(self):
        pipe = self.make_pipe()
        await pipe.pipe(**self.args())
        cases = [self.args(aid='regenerated'), self.args('edited'), self.args('branch', 'new-user', 'new-assistant', None)]
        for args in cases:
            self.assertIn('new chat', (await pipe.pipe(**args)).lower())
        new = self.args('imported', 'new-user', 'new-assistant', 'foreign-parent')
        new['__chat_id__'] = 'other-chat'
        self.assertIn('new chat', (await pipe.pipe(**new)).lower())
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.resources), 1)

    async def test_concurrent_duplicate_and_new_turn_never_repost(self):
        self.behavior = 'wait'
        pipe = self.make_pipe()
        task = asyncio.create_task(pipe.pipe(**self.args(mode='work')))
        await asyncio.wait_for(self.streaming.wait(), 1)
        duplicate = await self.make_pipe().pipe(**self.args(mode='work'))
        self.assertIn('IN_PROGRESS', duplicate)
        next_turn = self.args('next', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        self.assertIn('IN_PROGRESS', await pipe.pipe(**next_turn))
        self.release.set()
        self.assertEqual(await task, 'answer for first question')
        self.assertEqual(len(self.resources), 1)
        self.assertEqual(len(self.runs), 1)

    async def test_resource_uncertain_reconciles_marker_without_repost(self):
        self.resource_behavior = 'drop-after'
        result = await self.make_pipe().pipe(**self.args())
        self.assertEqual(result, 'answer for first question')
        self.assertEqual(len(self.mutations('/api/resources')), 1)
        self.assertEqual(len([r for r in self.requests if r[0] == 'GET' and r[1].startswith('/api/resources?')]), 1)

    async def test_resource_unknown_never_blind_reposts_on_retry(self):
        self.resource_behavior = 'drop-before'
        pipe = self.make_pipe()
        self.assertIn('UNKNOWN', await pipe.pipe(**self.args()))
        self.assertIn('UNKNOWN', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(len(self.mutations('/api/resources')), 1)
        self.assertEqual(self.runs, [])

    async def test_uncertain_run_reconciles_deterministic_request_once(self):
        self.behavior = 'post-drop'
        self.assertEqual(await self.make_pipe().pipe(**self.args(mode='work')), 'answer for first question')
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len([r for r in self.requests if r[0] == 'GET' and r[1].startswith('/api/runs?')]), 1)

    async def test_uncertain_run_after_oldest_500_uses_filtered_get_without_repost(self):
        self.behavior = 'post-drop-after-500'
        args = self.args(mode='work')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        gets = [r for r in self.requests if r[0] == 'GET' and r[1].startswith('/api/runs?')]
        self.assertEqual(len(gets), 1)
        self.assertEqual(parse_qs(urlsplit(gets[0][1]).query), {
            'threadId': ['thread-1'], 'requestId': [self.runs[-1]['requestId']]})
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.runs), 501)

    async def test_raw_whitespace_history_continues_and_real_edit_rejects(self):
        raw = ' first question\n'
        self.assertEqual(await self.make_pipe().pipe(**self.args(raw)), 'answer for first question')
        args = self.args('second', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        args['body']['messages'] = [
            {'role': 'user', 'content': raw},
            {'role': 'assistant', 'content': 'answer for first question'},
            {'role': 'user', 'content': 'transformed latest'},
        ]
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for second')
        third = self.args('third', 'user-message-3', 'assistant-message-3', 'assistant-message-2')
        third['body']['messages'] = [
            {'role': 'user', 'content': 'edited first'},
            {'role': 'user', 'content': 'second'},
            {'role': 'user', 'content': 'transformed latest'},
        ]
        self.assertIn('NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**third))
        self.assertEqual([r['input'] for r in self.runs], ['first question', 'second'])
        self.assertEqual(len(self.mutations('/api/runs')), 2)

    async def test_sse_errors_eof_invalid_schema_and_foreign_run_fail_truthfully(self):
        for behavior, code in [('sse-error', 'STREAM_ERROR'), ('eof', 'STREAM_EOF'), ('bad-schema', 'INVALID_RESPONSE'), ('wrong-run', 'INVALID_RESPONSE'), ('failed', 'RUN_FAILED')]:
            self.behavior = behavior
            args = self.args()
            args['__chat_id__'] = behavior
            result = await self.make_pipe().pipe(**args)
            self.assertIn(code, result, behavior)
            self.assertNotIn(TOKEN, result)
            self.assertNotIn('answer for', result)

    async def test_cancel_closes_stream_and_calls_core_cancel(self):
        self.behavior = 'wait'
        task = asyncio.create_task(self.make_pipe().pipe(**self.args(mode='work')))
        await asyncio.wait_for(self.streaming.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(self.disconnected.wait(), 1)
        self.assertEqual(self.runs[0]['state'], 'cancelled')
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 1)

    async def test_cancellation_during_uncertain_post_reconciles_and_cancels_without_retry(self):
        self.behavior = 'post-wait'
        task = asyncio.create_task(self.make_pipe().pipe(**self.args(mode='work')))
        await asyncio.wait_for(self.submitted.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(self.runs[0]['state'], 'cancelled')
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 1)

    async def test_deadline_cancels_known_run_and_reports_timeout(self):
        self.behavior = 'wait'
        self.config['timeout_seconds'] = 1
        self.write_config()
        result = await self.make_pipe().pipe(**self.args(mode='work'))
        self.assertIn('TIMEOUT', result)
        self.assertEqual(self.runs[0]['state'], 'cancelled')
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 1)

    async def test_deadline_completion_wins_cancel_and_persists_answer_for_duplicate(self):
        self.behavior = 'wait'
        self.cancel_behavior = 'completed'
        self.config['timeout_seconds'] = 1
        self.write_config()
        args = self.args(mode='work')
        self.assertIn('TIMEOUT', await self.make_pipe().pipe(**args))
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            self.assertEqual(db.execute('SELECT state,result FROM turns').fetchall(),
                             [('completed', 'answer for first question')])
        before = len(self.requests)
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertEqual(len(self.requests), before)
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 1)

    async def test_cancel_completion_wins_and_duplicate_recovers_answer(self):
        self.behavior = 'wait'
        self.cancel_behavior = 'completed'
        args = self.args(mode='work')
        task = asyncio.create_task(self.make_pipe().pipe(**args))
        await asyncio.wait_for(self.streaming.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 1)

    async def test_cancel_reconciles_already_completed_unknown_post_and_persists_answer(self):
        self.behavior = 'post-wait'
        args = self.args(mode='work')
        task = asyncio.create_task(self.make_pipe().pipe(**args))
        await asyncio.wait_for(self.submitted.wait(), 1)
        self.runs[0].update(state='completed', output='answer for first question')
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        before = len(self.requests)
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertEqual(len(self.requests), before)
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(len(self.mutations('/api/runs/run-1/cancel')), 0)

    async def test_legacy_completed_null_result_rehydrates_without_post(self):
        args = self.args(mode='work')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        database = self.root / 'data/mappings.sqlite3'
        with sqlite3.connect(database) as db:
            db.execute('UPDATE turns SET result=NULL')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertTrue(any(r[0] == 'GET' and r[1] == '/api/runs/run-1' for r in self.requests))
        with sqlite3.connect(database) as db:
            self.assertEqual(db.execute('SELECT result FROM turns').fetchall(), [('answer for first question',)])
        # Empty output is a valid completed answer, not a missing legacy value.
        with sqlite3.connect(database) as db:
            db.execute("UPDATE turns SET result=''")
        before = len(self.requests)
        self.assertEqual(await self.make_pipe().pipe(**args), '')
        self.assertEqual(len(self.requests), before)
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_legacy_older_completed_null_result_rehydrates_without_branch_or_post(self):
        first = self.args(mode='work')
        self.assertEqual(await self.make_pipe().pipe(**first), 'answer for first question')
        second = self.args('second', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        self.assertEqual(await self.make_pipe().pipe(**second), 'answer for second')
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            db.execute('UPDATE turns SET result=NULL WHERE user=?', ('user-message-1',))
        self.assertEqual(await self.make_pipe().pipe(**first), 'answer for first question')
        self.assertEqual(len(self.mutations('/api/runs')), 2)

    async def test_legacy_null_result_recovery_rejects_foreign_run_without_post(self):
        args = self.args(mode='work')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            db.execute('UPDATE turns SET result=NULL')
        self.runs[0]['ownerId'] = 'foreign'
        self.assertIn('INVALID_RESPONSE', await self.make_pipe().pipe(**args))
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            self.assertIsNone(db.execute('SELECT result FROM turns').fetchone()[0])

    async def test_legacy_completed_null_rehydrates_by_filtered_lookup_without_run_id(self):
        args = self.args(mode='work')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        with sqlite3.connect(self.root / 'data/mappings.sqlite3') as db:
            db.execute('UPDATE turns SET result=NULL,run=NULL')
        self.assertEqual(await self.make_pipe().pipe(**args), 'answer for first question')
        self.assertTrue(any(r[0] == 'GET' and 'requestId=' in r[1] for r in self.requests))
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_redirect_does_not_forward_bearer_and_scoped_token_denied(self):
        for behavior in ['redirect', 'scoped']:
            self.behavior = behavior
            result = await self.make_pipe().pipe(**self.args())
            self.assertIn('Anywhere', result)
            self.assertNotIn(TOKEN, result)
        self.assertFalse(any(r[1] == '/redirect-target' for r in self.requests))
        self.assertEqual(self.resources, [])

    async def test_config_file_permissions_symlinks_and_missing_canonical_schema_fail_closed(self):
        self.config_path.chmod(0o644)
        self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.config_path.chmod(0o600)
        other = self.root / 'link.json'
        other.symlink_to(self.config_path)
        with patch.dict(os.environ, {'ANYWHERE_OPENWEBUI_CONFIG': str(other)}):
            self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.config['schemas_path'] = str(self.root / 'absent.json')
        self.write_config()
        self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(self.requests, [])


    async def test_owner_scope_and_foreign_principal_fail_before_mutation(self):
        for value in ['foreign', 'non-admin']:
            self.principal_behavior = value
            self.assertIn('OWNER_REQUIRED', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(self.mutations('/api/resources'), [])
        self.assertEqual(self.mutations('/api/runs'), [])

    async def test_unknown_run_reservation_never_reposts(self):
        self.behavior = 'run-drop-before'
        self.assertIn('RUN_UNKNOWN', await self.make_pipe().pipe(**self.args()))
        self.assertIn('RUN_UNKNOWN', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(len(self.mutations('/api/runs')), 1)
        self.assertEqual(self.runs, [])

    async def test_post_redirect_invalid_schema_and_foreign_stream_fail_closed(self):
        for behavior, code in [('post-redirect', 'REDIRECT'), ('post-invalid', 'INVALID_RESPONSE'), ('wrong-thread', 'INVALID_RESPONSE')]:
            self.behavior = behavior
            args = self.args()
            args['__chat_id__'] = behavior
            result = await self.make_pipe().pipe(**args)
            self.assertIn(code, result)
            self.assertNotIn(TOKEN, result)
        self.assertFalse(any(r[1] == '/redirect-target' for r in self.requests))
        self.assertEqual(len(self.mutations('/api/runs')), 3)

    async def test_changed_mode_and_older_history_edits_do_not_submit(self):
        pipe = self.make_pipe()
        await pipe.pipe(**self.args())
        self.assertIn('REQUEST_CONFLICT', await pipe.pipe(**self.args(mode='work')))
        args = self.args('second', 'user-message-2', 'assistant-message-2', 'assistant-message-1')
        args['body']['messages'] = [{'role': 'user', 'content': 'edited first'}, {'role': 'assistant', 'content': 'old answer'}, {'role': 'user', 'content': 'transformed latest'}]
        self.assertIn('NEW_CHAT_REQUIRED', await pipe.pipe(**args))
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_input_shapes_and_non_loopback_origins_fail_before_http(self):
        for value in ['', ' ' * 4, [{'type': 'image_url'}]]:
            self.assertIn('INVALID_INPUT', await self.make_pipe().pipe(**self.args(text=value)))
        for origin in ['http://example.com', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com/?token=secret']:
            self.config['base_url'] = origin
            self.write_config()
            self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(self.requests, [])

    async def test_auxiliary_guard_precedes_missing_configuration(self):
        with patch.dict(os.environ, {'ANYWHERE_OPENWEBUI_CONFIG': str(self.root / 'absent.json')}):
            self.assertEqual(await self.make_pipe().pipe({}, __task__='new-task'), '')
        self.assertFalse((self.root / 'data').exists())
        self.assertEqual(self.requests, [])

    async def test_valid_large_turn_uses_canonical_limit_without_sse_line_failure(self):
        text = 'x' * 90000
        self.assertEqual(await self.make_pipe().pipe(**self.args(text=text)), 'answer for ' + text)
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_http_json_split_across_tcp_chunks_is_read_completely(self):
        self.behavior = 'post-chunked'
        self.assertEqual(await self.make_pipe().pipe(**self.args()), 'answer for first question')
        self.assertEqual(len(self.mutations('/api/runs')), 1)

    async def test_malformed_canonical_schema_is_safe_configuration_error(self):
        schema = self.root / 'malformed.json'
        schema.write_text(json.dumps({'Principal': {'type': 'not-a-jsonschema-type'}}))
        self.config['schemas_path'] = str(schema)
        self.write_config()
        self.assertIn('CONFIGURATION', await self.make_pipe().pipe(**self.args()))
        self.assertEqual(self.requests, [])

    async def test_subsequent_turn_succeeds_after_failed_or_cancelled_turn_in_same_chat(self):
        # Turn 1 completes, Turn 2 fails terminally (RUN_FAILED), Turn 3 must still succeed on the same chat/thread.
        first = self.args('first question', 'u1', 'a1', None)
        self.assertEqual(await self.make_pipe().pipe(**first), 'answer for first question')
        self.behavior = 'failed'
        second = self.args('0.', 'u2', 'a2', 'a1')
        second['body']['messages'] = [
            {'role': 'user', 'content': 'first question'},
            {'role': 'assistant', 'content': 'answer for first question'},
            {'role': 'user', 'content': '0.'},
        ]
        self.assertIn('RUN_FAILED', await self.make_pipe().pipe(**second))
        self.behavior = 'complete'
        third = self.args('next question', 'u3', 'a3', 'a2')
        third['body']['messages'] = [
            {'role': 'user', 'content': 'first question'},
            {'role': 'assistant', 'content': 'answer for first question'},
            {'role': 'user', 'content': '0.'},
            {'role': 'assistant', 'content': 'Anywhere [RUN_FAILED].'},
            {'role': 'user', 'content': 'next question'},
        ]
        self.assertEqual(await self.make_pipe().pipe(**third), 'answer for next question')
        self.assertEqual(len(self.mutations('/api/runs')), 3)
        self.assertEqual(len({r['threadId'] for r in self.runs}), 1)

        # Cancelling Turn 4 (Stop) must also allow Turn 5 to continue in the same chat.
        self.streaming.clear()
        self.behavior = 'wait'
        fourth = self.args('stopped turn', 'u4', 'a4', 'a3')
        fourth['body']['messages'] = third['body']['messages'] + [
            {'role': 'assistant', 'content': 'answer for next question'},
            {'role': 'user', 'content': 'stopped turn'},
        ]
        task = asyncio.create_task(self.make_pipe().pipe(**fourth))
        await asyncio.wait_for(self.streaming.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.behavior = 'complete'
        fifth = self.args('after stop', 'u5', 'a5', 'a4')
        fifth['body']['messages'] = fourth['body']['messages'] + [
            {'role': 'assistant', 'content': ''},
            {'role': 'user', 'content': 'after stop'},
        ]
        self.assertEqual(await self.make_pipe().pipe(**fifth), 'answer for after stop')

    async def test_unresolved_reserved_turn_still_blocks_new_turn_with_in_progress(self):
        self.behavior = 'run-drop-before'
        first = self.args('uncertain', 'u1', 'a1', None)
        self.assertIn('RUN_UNKNOWN', await self.make_pipe().pipe(**first))
        self.behavior = 'complete'
        second = self.args('follow up', 'u2', 'a2', 'a1')
        second['body']['messages'] = [{'role': 'user', 'content': 'uncertain'}, {'role': 'assistant', 'content': 'Anywhere [RUN_UNKNOWN].'}, {'role': 'user', 'content': 'follow up'}]
        self.assertIn('IN_PROGRESS_NEW_CHAT_REQUIRED', await self.make_pipe().pipe(**second))


if __name__ == '__main__':
    unittest.main()
