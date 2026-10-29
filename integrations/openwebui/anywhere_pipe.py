"""
title: Anywhere
description: Private owner Discuss and Work through the canonical Anywhere API.
version: 1.0.0
"""
import asyncio
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import sqlite3
import stat
from urllib.parse import quote, urlencode, urlsplit

import aiohttp
from jsonschema import Draft7Validator, FormatChecker, SchemaError


class PipeError(Exception):
    """Only fixed, credential-free codes cross the Function boundary."""


def private_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536:
            raise ValueError('private regular file required')
        return json.load(stream)


def identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and not any(ord(c) < 32 for c in value)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


class Config:
    def __init__(self):
        try:
            value = private_json(os.environ['ANYWHERE_OPENWEBUI_CONFIG'])
            required = {'base_url', 'token', 'owner_id', 'openwebui_user_id', 'project_id', 'schemas_path', 'data_dir', 'timeout_seconds'}
            if set(value) != required:
                raise ValueError('config keys')
            self.__dict__.update(value)
            parsed = urlsplit(self.base_url)
            try:
                loopback = ipaddress.ip_address(parsed.hostname).is_loopback
            except ValueError:
                loopback = False
            if parsed.scheme not in ('https', 'http') or not parsed.hostname or (parsed.scheme == 'http' and not loopback) or parsed.username or parsed.password or parsed.path not in ('', '/') or parsed.query or parsed.fragment:
                raise ValueError('origin')
            self.base_url = self.base_url.rstrip('/')
            if not isinstance(self.token, str) or not self.token or any(c.isspace() for c in self.token):
                raise ValueError('token')
            if not all(identifier(x) for x in (self.owner_id, self.openwebui_user_id, self.project_id)):
                raise ValueError('identity')
            if isinstance(self.timeout_seconds, bool) or not isinstance(self.timeout_seconds, (int, float)) or not 0.01 <= self.timeout_seconds <= 86400:
                raise ValueError('deadline')
            schemas = json.loads(Path(self.schemas_path).read_text())
            self.validators = {}
            for name in ('Principal', 'ResourceInput', 'Resource', 'RunInput', 'Run'):
                Draft7Validator.check_schema(schemas[name])
                self.validators[name] = Draft7Validator(schemas[name], format_checker=FormatChecker())
            if not Path(self.data_dir).is_absolute():
                raise ValueError('state path')
        except (OSError, ValueError, TypeError, KeyError, AttributeError, SchemaError):
            raise PipeError('CONFIGURATION') from None

    def validate(self, name, value):
        if not self.validators[name].is_valid(value):
            raise PipeError('INVALID_RESPONSE')
        return value


class State:
    def __init__(self, config, chat):
        root = Path(config.data_dir)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if root.is_symlink() or root.stat().st_uid != os.getuid() or stat.S_IMODE(root.stat().st_mode) != 0o700:
            raise PipeError('CONFIGURATION')
        self.key = digest([config.base_url, config.owner_id, config.openwebui_user_id, config.project_id, chat])
        self.lock = os.open(root / (self.key + '.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(self.lock)
            raise PipeError('IN_PROGRESS') from None
        self.db = None
        try:
            path = root / 'mappings.sqlite3'
            fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            os.close(fd)
            self.db = sqlite3.connect(path, timeout=1)
            self.db.row_factory = sqlite3.Row
            self.db.executescript('''
                PRAGMA journal_mode=WAL;
                PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS chats (key TEXT PRIMARY KEY, marker TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, thread TEXT);
                CREATE TABLE IF NOT EXISTS turns (chat TEXT NOT NULL, user TEXT NOT NULL, assistant TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT, run TEXT, state TEXT NOT NULL, result TEXT, PRIMARY KEY(chat,user), UNIQUE(chat,assistant));
            ''')
            self.db.execute('INSERT OR IGNORE INTO chats(key,marker) VALUES (?,?)', (self.key, 'openwebui:' + self.key))
            self.db.commit()
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.db is not None:
            self.db.close()
        os.close(self.lock)

    def chat(self):
        return dict(self.db.execute('SELECT * FROM chats WHERE key=?', (self.key,)).fetchone())

    def turns(self):
        return [dict(row) for row in self.db.execute('SELECT * FROM turns WHERE chat=? ORDER BY rowid', (self.key,))]

    def update_chat(self, **values):
        self.db.execute('UPDATE chats SET ' + ','.join(k + '=?' for k in values) + ' WHERE key=?', (*values.values(), self.key))
        self.db.commit()

    def update_turn(self, user, **values):
        self.db.execute('UPDATE turns SET ' + ','.join(k + '=?' for k in values) + ' WHERE chat=? AND user=?', (*values.values(), self.key, user))
        self.db.commit()

    def save_run(self, user, run):
        self.update_turn(user, run=run['id'], state=run['state'],
                         result=run['output'] if run['state'] == 'completed' else None)


class API:
    def __init__(self, config, session):
        self.config, self.session = config, session

    async def request(self, method, path, payload=None, schema=None):
        try:
            async with self.session.request(method, self.config.base_url + path, json=payload, allow_redirects=False) as response:
                if 300 <= response.status < 400:
                    raise PipeError('REDIRECT_REFUSED')
                if not 200 <= response.status < 300:
                    raise PipeError('HTTP_ERROR_' + str(response.status))
                raw = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    raw.extend(chunk)
                    if len(raw) > 8 * 1024 * 1024:
                        raise PipeError('INVALID_RESPONSE')
                try:
                    value = json.loads(raw)
                except (ValueError, UnicodeError):
                    raise PipeError('INVALID_RESPONSE') from None
                return self.config.validate(schema, value) if schema else value
        except aiohttp.ClientError:
            raise PipeError('NETWORK_UNKNOWN') from None

    def resource(self, value, kind, parent=None):
        self.config.validate('Resource', value)
        if value['ownerId'] != self.config.owner_id or value['kind'] != kind or not value['enabled'] or (parent is not None and value.get('parentId') != parent):
            raise PipeError('INVALID_RESPONSE')
        return value

    def run(self, value, payload, run_id=None):
        self.config.validate('Run', value)
        if value['ownerId'] != self.config.owner_id or (run_id is not None and value['id'] != run_id) or any(value.get(k) != v for k, v in payload.items()) or value.get('targetId') is not None or value.get('attachmentIds'):
            raise PipeError('INVALID_RESPONSE')
        return value

    async def find_thread(self, marker):
        values = await self.request('GET', '/api/resources?kind=thread')
        if not isinstance(values, list):
            raise PipeError('INVALID_RESPONSE')
        matches = []
        for value in values:
            self.config.validate('Resource', value)
            if value.get('config', {}).get('openwebuiMarker') == marker:
                matches.append(self.resource(value, 'thread', self.config.project_id))
        if len(matches) > 1:
            raise PipeError('RESOURCE_CONFLICT')
        return matches[0] if matches else None

    async def find_run(self, payload):
        values = await self.request('GET', '/api/runs?' + urlencode({'threadId': payload['threadId'], 'requestId': payload['requestId']}))
        if not isinstance(values, list):
            raise PipeError('INVALID_RESPONSE')
        matches = []
        for value in values:
            self.config.validate('Run', value)
            if value['requestId'] == payload['requestId']:
                matches.append(self.run(value, payload))
        if len(matches) > 1:
            raise PipeError('REQUEST_CONFLICT')
        return matches[0] if matches else None

    async def stream(self, run, payload, emit):
        url = self.config.base_url + '/api/runs/' + quote(run['id'], safe='') + '/events'
        try:
            async with self.session.get(url, allow_redirects=False) as response:
                if 300 <= response.status < 400:
                    raise PipeError('REDIRECT_REFUSED')
                if response.status != 200 or response.content_type != 'text/event-stream':
                    raise PipeError('STREAM_ERROR')
                event, data, size = '', [], 0
                async for raw in response.content:
                    size += len(raw)
                    if size > 2 * 1024 * 1024:
                        raise PipeError('INVALID_RESPONSE')
                    try:
                        line = raw.decode('utf-8').rstrip('\r\n')
                    except UnicodeError:
                        raise PipeError('INVALID_RESPONSE') from None
                    if not line:
                        if event == 'error':
                            raise PipeError('STREAM_ERROR')
                        if event == 'state' and data:
                            try:
                                value = json.loads('\n'.join(data))
                            except ValueError:
                                raise PipeError('INVALID_RESPONSE') from None
                            run = self.run(value, payload, run['id'])
                            await emit(run['state'])
                            if run['state'] in ('completed', 'failed', 'cancelled', 'unknown'):
                                return run
                        event, data, size = '', [], 0
                    elif line.startswith('event:'):
                        event = line[6:].lstrip()
                    elif line.startswith('data:'):
                        data.append(line[5:].lstrip())
                raise PipeError('STREAM_EOF')
        except aiohttp.ClientError:
            raise PipeError('STREAM_ERROR') from None


class Pipe:
    def __init__(self):
        self.type = 'manifold'
        self.name = 'Anywhere / '

    def pipes(self):
        return [{'id': 'discuss', 'name': 'Discuss'}, {'id': 'work', 'name': 'Work'}]

    async def pipe(self, body: dict, __user__: dict = None, __chat_id__: str = None,
                   __message_id__: str = None, __metadata__: dict = None,
                   __task__: str = None, __event_emitter__=None, __files__=None):
        # Auxiliary tasks must not even load credentials or touch the state directory.
        if __task__ is not None:
            return ''
        state = None
        try:
            config = Config()
            if not isinstance(__user__, dict) or __user__.get('id') != config.openwebui_user_id:
                raise PipeError('ACCESS_DENIED')
            meta = __metadata__ or {}
            message = meta.get('user_message')
            user_id = meta.get('user_message_id')
            if not all(identifier(x) for x in (__chat_id__, __message_id__, user_id)) or not isinstance(message, dict) or message.get('id') != user_id or message.get('role') != 'user' or 'parentId' not in message:
                raise PipeError('IDENTITY_REQUIRED')
            if meta.get('regeneration_message_id') or __files__ or message.get('files') or message.get('childrenIds', [__message_id__]) != [__message_id__]:
                raise PipeError('NEW_CHAT_REQUIRED')
            text = message.get('content')
            if not isinstance(text, str) or not text.strip() or len(text.strip()) > 100000:
                raise PipeError('INVALID_INPUT')
            text = text.strip()
            mode = body.get('model')
            if mode not in ('anywhere.discuss', 'anywhere.work'):
                raise PipeError('INVALID_INPUT')
            mode = mode.split('.')[1]
            fingerprint = digest([user_id, __message_id__, text, mode, message['parentId']])
            state = State(config, __chat_id__)
            turns = state.turns()
            previous = next((t for t in turns if t['user'] == user_id), None)
            if previous:
                if previous['fingerprint'] != fingerprint:
                    raise PipeError('REQUEST_CONFLICT_NEW_CHAT_REQUIRED')
                if previous['state'] == 'completed' and previous['result'] is not None:
                    return previous['result']
                if turns[-1]['user'] != user_id and previous['state'] != 'completed':
                    raise PipeError('NEW_CHAT_REQUIRED')
            else:
                if turns and turns[-1]['state'] != 'completed':
                    raise PipeError('IN_PROGRESS_NEW_CHAT_REQUIRED')
                if message['parentId'] != (turns[-1]['assistant'] if turns else None):
                    raise PipeError('NEW_CHAT_REQUIRED')
                history = body.get('messages', [])
                if not isinstance(history, list):
                    raise PipeError('INVALID_INPUT')
                users = [m.get('content') for m in history if isinstance(m, dict) and m.get('role') == 'user']
                if not turns and (len(users) > 1 or any(isinstance(m, dict) and m.get('role') == 'assistant' for m in history)):
                    raise PipeError('NEW_CHAT_REQUIRED')
                # When history is present, reject edits of earlier turns. The latest
                # body message may be transformed by RAG and is deliberately ignored.
                if len(users) > 1:
                    past = [json.loads(t['payload'])['input'] for t in turns if t['payload']]
                    if any(not isinstance(value, str) for value in users[:-1]) or [value.strip() for value in users[:-1]] != past:
                        raise PipeError('NEW_CHAT_REQUIRED')
            async def emit(value):
                if __event_emitter__:
                    await __event_emitter__({'type': 'status', 'data': {'description': 'Anywhere: ' + value, 'done': value in ('completed', 'failed', 'cancelled', 'unknown')}})
            async with aiohttp.ClientSession(headers={'Authorization': 'Bearer ' + config.token}, timeout=aiohttp.ClientTimeout(total=None, connect=10, sock_read=None), read_bufsize=2 * 1024 * 1024, trust_env=False) as session:
                api = API(config, session)
                payload = json.loads(previous['payload']) if previous and previous['payload'] else None
                run = None
                try:
                    async with asyncio.timeout(config.timeout_seconds):
                        principal = await api.request('GET', '/api/me', schema='Principal')
                        if principal['ownerId'] != config.owner_id or principal['admin'] is not True or principal['projectIds'] != []:
                            raise PipeError('OWNER_REQUIRED')
                        project = await api.request('GET', '/api/resources/' + quote(config.project_id, safe=''), schema='Resource')
                        api.resource(project, 'project')
                        if project['id'] != config.project_id:
                            raise PipeError('INVALID_RESPONSE')
                        chat = state.chat()
                        if not chat['thread']:
                            if chat['reserved']:
                                thread = await api.find_thread(chat['marker'])
                            else:
                                resource = {'kind': 'thread', 'name': 'Open WebUI chat', 'parentId': config.project_id, 'enabled': True, 'config': {'openwebuiMarker': chat['marker']}, 'capabilities': []}
                                config.validate('ResourceInput', resource)
                                state.update_chat(reserved=1)
                                try:
                                    thread = api.resource(await api.request('POST', '/api/resources', resource, 'Resource'), 'thread', config.project_id)
                                except PipeError as error:
                                    if str(error) != 'NETWORK_UNKNOWN' and not str(error).startswith('HTTP_ERROR_5'):
                                        raise
                                    thread = await api.find_thread(chat['marker'])
                            if not thread:
                                raise PipeError('RESOURCE_UNKNOWN')
                            state.update_chat(thread=thread['id'])
                            chat = state.chat()
                        if not previous:
                            payload = {'projectId': config.project_id, 'threadId': chat['thread'], 'input': text, 'mode': mode, 'requestId': 'openwebui-' + digest([state.key, user_id, __message_id__])}
                            config.validate('RunInput', payload)
                            state.db.execute('INSERT INTO turns(chat,user,assistant,fingerprint,payload,state) VALUES(?,?,?,?,?,?)', (state.key, user_id, __message_id__, fingerprint, json.dumps(payload), 'reserved'))
                            state.db.commit()
                            try:
                                run = api.run(await api.request('POST', '/api/runs', payload, 'Run'), payload)
                            except PipeError as error:
                                if str(error) != 'NETWORK_UNKNOWN' and not str(error).startswith('HTTP_ERROR_5'):
                                    raise
                                run = await api.find_run(payload)
                        elif previous['run']:
                            run = api.run(await api.request('GET', '/api/runs/' + quote(previous['run'], safe=''), schema='Run'), payload, previous['run'])
                        else:
                            run = await api.find_run(payload)
                        if run is None:
                            raise PipeError('RUN_UNKNOWN')
                        state.save_run(user_id, run)
                        if run['state'] not in ('completed', 'failed', 'cancelled', 'unknown'):
                            run = await api.stream(run, payload, emit)
                            state.save_run(user_id, run)
                        if run['state'] != 'completed':
                            raise PipeError('RUN_' + run['state'].upper())
                        return run['output']
                except (asyncio.CancelledError, TimeoutError) as error:
                    # A separate short bounded read/cancel phase runs after the expired
                    # chat deadline and after SSE's context manager has closed its socket.
                    async def cancel_remote():
                        async with asyncio.timeout(5):
                            known = run
                            if known is None and payload:
                                known = await api.find_run(payload)
                            if known:
                                state.save_run(user_id, known)
                                if known['state'] not in ('completed', 'failed', 'cancelled'):
                                    known = api.run(await api.request('POST', '/api/runs/' + quote(known['id'], safe='') + '/cancel', schema='Run'), payload, known['id'])
                                    state.save_run(user_id, known)
                    try:
                        await cancel_remote()
                    except (PipeError, TimeoutError, aiohttp.ClientError):
                        pass  # The durable reservation remains unresolved; no repost.
                    if isinstance(error, asyncio.CancelledError):
                        raise
                    raise PipeError('TIMEOUT_DEADLINE') from None
        except PipeError as error:
            code = str(error)
            suffix = ' Start a new chat for branches, edits or regeneration.' if 'NEW_CHAT_REQUIRED' in code or 'CONFLICT' in code else ''
            return 'Anywhere [' + code + '].' + suffix
        except (OSError, sqlite3.Error):
            return 'Anywhere [STATE_UNAVAILABLE].'
        finally:
            if state:
                state.close()
