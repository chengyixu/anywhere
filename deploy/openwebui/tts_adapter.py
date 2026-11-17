#!/usr/bin/env python3
"""Loopback OpenAI-compatible /v1/audio/speech adapter for Volcengine Doubao speech synthesis 2.0.

Open WebUI's native OpenAI TTS engine posts one sentence at a time; this service forwards it to the
v3 chunked HTTP endpoint and answers with a single mp3. Credentials come only from systemd credentials.
"""
from dataclasses import dataclass
import hmac
import json
import os
from pathlib import Path
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.error
import urllib.request

UPSTREAM_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'
RESOURCE_ID = 'seed-tts-2.0'
MAX_INPUT_CHARACTERS = 1000
MAX_REQUEST_BYTES = 64 * 1024
MAX_AUDIO_BYTES = 32 * 1024 * 1024
UPSTREAM_TIMEOUT_SECONDS = 30
STREAM_END = 20000000
VOICE_PATTERN = re.compile(r'[a-z]{2,3}_[a-z0-9_]{1,60}_bigtts')
MIN_TOKEN_CHARACTERS = 32


@dataclass(frozen=True)
class Config:
    upstream_url: str
    api_key: str
    token: str
    default_voice: str


class RequestRejected(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


class UpstreamFailed(Exception):
    pass


def read_credential(directory, name):
    path = Path(directory) / name
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'Credential {name} is missing')
    value = path.read_text().strip()
    if not value:
        raise ValueError(f'Credential {name} is empty')
    return value


def load_config(environment):
    directory = environment.get('CREDENTIALS_DIRECTORY')
    if not directory:
        raise ValueError('CREDENTIALS_DIRECTORY is required')
    token = read_credential(directory, 'adapter-token')
    if len(token) < MIN_TOKEN_CHARACTERS:
        raise ValueError('Adapter token is too short')
    voice = environment.get('TTS_DEFAULT_VOICE', '')
    if not VOICE_PATTERN.fullmatch(voice):
        raise ValueError('TTS_DEFAULT_VOICE must be a Volcengine speaker id')
    return Config(environment.get('TTS_UPSTREAM_URL', UPSTREAM_URL), read_credential(directory, 'volcengine-key'), token, voice)


def parse_request(raw, config):
    try:
        payload = json.loads(raw)
    except ValueError:
        raise RequestRejected(400, 'TTS_REQUEST_INVALID') from None
    if not isinstance(payload, dict):
        raise RequestRejected(400, 'TTS_REQUEST_INVALID')
    text = payload.get('input')
    if not isinstance(text, str) or not text.strip():
        raise RequestRejected(400, 'TTS_INPUT_REQUIRED')
    if len(text) > MAX_INPUT_CHARACTERS:
        raise RequestRejected(413, 'TTS_INPUT_TOO_LONG')
    voice = payload.get('voice', config.default_voice)
    if not isinstance(voice, str) or not VOICE_PATTERN.fullmatch(voice):
        raise RequestRejected(400, 'TTS_VOICE_INVALID')
    if payload.get('response_format', 'mp3') != 'mp3':
        raise RequestRejected(400, 'TTS_FORMAT_UNSUPPORTED')
    speed = payload.get('speed', 1)
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or speed <= 0:
        raise RequestRejected(400, 'TTS_SPEED_INVALID')
    audio_params = {'format': 'mp3', 'sample_rate': 24000}
    rate = max(-50, min(100, round((speed - 1) * 100)))
    if rate:
        audio_params['speech_rate'] = rate
    return {'req_params': {'text': text, 'speaker': voice, 'audio_params': audio_params}}


def decode_stream(body):
    """Concatenate base64 audio frames; the stream must finish with the documented end code."""
    import base64
    decoder, position, audio, finished = json.JSONDecoder(), 0, bytearray(), False
    text = body.decode('utf-8')
    while True:
        while position < len(text) and text[position].isspace():
            position += 1
        if position >= len(text):
            break
        frame, position = decoder.raw_decode(text, position)
        code = frame.get('code') if isinstance(frame, dict) else None
        if code == STREAM_END:
            finished = True
        elif code != 0:
            raise UpstreamFailed()
        elif frame.get('data'):
            audio.extend(base64.b64decode(frame['data'], validate=True))
            if len(audio) > MAX_AUDIO_BYTES:
                raise UpstreamFailed()
    if not finished or not audio:
        raise UpstreamFailed()
    return bytes(audio)


def synthesize(config, body):
    request = urllib.request.Request(config.upstream_url, data=json.dumps(body).encode(), method='POST', headers={
        'X-Api-Key': config.api_key, 'X-Api-Resource-Id': RESOURCE_ID, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
            return decode_stream(response.read(MAX_AUDIO_BYTES * 2))
    except (urllib.error.URLError, OSError, ValueError):
        raise UpstreamFailed() from None


def make_server(config, host, port):
    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, content_type, payload):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def reject(self, status, code):
            self.reply(status, 'application/json', json.dumps({'error': {'code': code}}).encode())

        def do_GET(self):
            if self.path == '/health':
                self.reply(200, 'application/json', b'{"status": true}')
            else:
                self.reject(404, 'TTS_NOT_FOUND')

        def do_POST(self):
            if self.path != '/v1/audio/speech':
                return self.reject(404, 'TTS_NOT_FOUND')
            supplied = self.headers.get('Authorization', '')
            if not hmac.compare_digest(supplied.encode(), f'Bearer {config.token}'.encode()):
                return self.reject(401, 'TTS_UNAUTHORIZED')
            try:
                length = int(self.headers.get('Content-Length', ''))
                if not 0 < length <= MAX_REQUEST_BYTES:
                    raise ValueError
            except ValueError:
                return self.reject(400, 'TTS_REQUEST_INVALID')
            try:
                body = parse_request(self.rfile.read(length), config)
                self.reply(200, 'audio/mpeg', synthesize(config, body))
            except RequestRejected as rejected:
                self.reject(rejected.status, rejected.code)
            except UpstreamFailed:
                self.reject(502, 'TTS_UPSTREAM')

        def log_message(self, format, *args):
            pass

    return ThreadingHTTPServer((host, port), Handler)


def main():
    config = load_config(os.environ)
    server = make_server(config, '127.0.0.1', int(os.environ.get('TTS_PORT', '4881')))
    print(f'tts adapter listening on 127.0.0.1:{server.server_port}', file=sys.stderr, flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
