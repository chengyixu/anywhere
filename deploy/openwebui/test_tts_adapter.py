"""Contract tests for the OpenAI-compatible speech adapter; only the Volcengine HTTP upstream is faked."""
import base64
import http.server
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('tts_adapter', HERE / 'tts_adapter.py')
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)

TOKEN = 'local-token-' + 'x' * 40
SPEAKER = 'zh_female_xiaohe_uranus_bigtts'


def serve(handler):
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def b64(data):
    return base64.b64encode(data).decode()


class FakeUpstream:
    """Records requests and replies with the configured line-delimited JSON body."""

    def __init__(self, lines, status=200):
        self.calls = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                outer.calls.append({'path': self.path, 'headers': dict(self.headers), 'body': json.loads(body)})
                payload = ''.join(json.dumps(line) + '\n' for line in lines).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.server = serve(Handler)
        self.url = f'http://127.0.0.1:{self.server.server_port}/api/v3/tts/unidirectional'

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class AdapterContracts(unittest.TestCase):
    def start(self, lines, status=200):
        upstream = FakeUpstream(lines, status)
        self.addCleanup(upstream.close)
        config = adapter.Config(upstream_url=upstream.url, api_key='volc-secret-key', token=TOKEN, default_voice=SPEAKER)
        server = adapter.make_server(config, '127.0.0.1', 0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        return upstream, f'http://127.0.0.1:{server.server_port}'

    def post(self, base, payload, token=TOKEN, raw=None):
        data = raw if raw is not None else json.dumps(payload).encode()
        headers = {'Content-Type': 'application/json'}
        if token is not None:
            headers['Authorization'] = f'Bearer {token}'
        request = urllib.request.Request(base + '/v1/audio/speech', data=data, headers=headers, method='POST')
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read()

    def test_translates_openai_speech_to_one_mp3_from_streamed_chunks(self):
        upstream, base = self.start([
            {'code': 0, 'message': '', 'data': b64(b'ID3-first-')},
            {'code': 0, 'message': '', 'data': b64(b'second')},
            {'code': 0, 'message': '', 'data': None, 'sentence': {'text': 'hi'}},
            {'code': 20000000, 'message': 'OK', 'data': None, 'usage': {'text_words': 5}},
        ])
        status, headers, body = self.post(base, {'model': 'tts-1', 'input': '你好，世界。', 'voice': SPEAKER, 'response_format': 'mp3'})
        self.assertEqual((status, headers['Content-Type'], body), (200, 'audio/mpeg', b'ID3-first-second'))
        self.assertEqual(headers['Content-Length'], str(len(body)))
        call, = upstream.calls
        self.assertEqual(call['headers']['X-Api-Key'], 'volc-secret-key')
        self.assertEqual(call['headers']['X-Api-Resource-Id'], 'seed-tts-2.0')
        self.assertEqual(call['body'], {'req_params': {'text': '你好，世界。', 'speaker': SPEAKER, 'audio_params': {'format': 'mp3', 'sample_rate': 24000}}})

    def test_uses_configured_default_voice_and_maps_speed_to_speech_rate(self):
        upstream, base = self.start([{'code': 0, 'data': b64(b'a')}, {'code': 20000000, 'data': None}])
        self.assertEqual(self.post(base, {'input': 'fast', 'speed': 1.5})[0], 200)
        self.assertEqual(self.post(base, {'input': 'slow', 'speed': 0.1})[0], 200)
        self.assertEqual(self.post(base, {'input': 'normal', 'speed': 1})[0], 200)
        params = [call['body']['req_params'] for call in upstream.calls]
        self.assertEqual([p['speaker'] for p in params], [SPEAKER] * 3)
        self.assertEqual(params[0]['audio_params']['speech_rate'], 50)
        self.assertEqual(params[1]['audio_params']['speech_rate'], -50)
        self.assertNotIn('speech_rate', params[2]['audio_params'])

    def test_requires_the_local_bearer_token_before_any_upstream_call(self):
        upstream, base = self.start([])
        for token in (None, 'wrong', TOKEN + 'x'):
            status, _, body = self.post(base, {'input': 'hi'}, token=token)
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body), {'error': {'code': 'TTS_UNAUTHORIZED'}})
        self.assertEqual(upstream.calls, [])

    def test_rejects_invalid_requests_with_fixed_codes_and_no_upstream_call(self):
        upstream, base = self.start([])
        cases = [
            ({'input': ''}, None, 400, 'TTS_INPUT_REQUIRED'),
            ({'input': '   '}, None, 400, 'TTS_INPUT_REQUIRED'),
            ({'input': 5}, None, 400, 'TTS_INPUT_REQUIRED'),
            ({'input': 'x' * (adapter.MAX_INPUT_CHARACTERS + 1)}, None, 413, 'TTS_INPUT_TOO_LONG'),
            ({'input': 'hi', 'voice': 'alloy; drop'}, None, 400, 'TTS_VOICE_INVALID'),
            ({'input': 'hi', 'voice': '../etc'}, None, 400, 'TTS_VOICE_INVALID'),
            ({'input': 'hi', 'speed': 'fast'}, None, 400, 'TTS_SPEED_INVALID'),
            ({'input': 'hi', 'response_format': 'wav'}, None, 400, 'TTS_FORMAT_UNSUPPORTED'),
            (None, b'not json', 400, 'TTS_REQUEST_INVALID'),
            (None, b'[1]', 400, 'TTS_REQUEST_INVALID'),
        ]
        for payload, raw, status, code in cases:
            with self.subTest(code=code, payload=str(payload)[:30]):
                got_status, _, body = self.post(base, payload, raw=raw)
                self.assertEqual((got_status, json.loads(body)), (status, {'error': {'code': code}}))
        self.assertEqual(upstream.calls, [])

    def test_upstream_failures_become_502_without_leaking_upstream_text_or_key(self):
        for status, lines in (
            (200, [{'code': 45000000, 'message': 'resource secret detail volc-secret-key'}]),
            (403, [{'code': 45000030, 'message': 'requested resource not granted'}]),
            (200, [{'code': 0, 'data': b64(b'partial')}]),
            (200, [{'code': 20000000, 'data': None}]),
        ):
            with self.subTest(status=status, lines=str(lines)[:40]):
                _, base = self.start(lines, status)
                got_status, _, body = self.post(base, {'input': 'hi'})
                self.assertEqual((got_status, json.loads(body)), (502, {'error': {'code': 'TTS_UPSTREAM'}}))
                self.assertNotIn(b'secret', body)

    def test_unreachable_upstream_is_502(self):
        config = adapter.Config(upstream_url='http://127.0.0.1:9/none', api_key='k', token=TOKEN, default_voice=SPEAKER)
        server = adapter.make_server(config, '127.0.0.1', 0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        status, _, body = self.post(f'http://127.0.0.1:{server.server_port}', {'input': 'hi'})
        self.assertEqual((status, json.loads(body)), (502, {'error': {'code': 'TTS_UPSTREAM'}}))

    def test_health_and_unknown_routes(self):
        _, base = self.start([])
        with urllib.request.urlopen(base + '/health', timeout=5) as response:
            self.assertEqual(json.load(response), {'status': True})
        for path in ('/v1/audio/models', '/'):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(base + path, timeout=5)
            self.assertEqual(caught.exception.code, 404)

    def test_loads_credentials_from_a_systemd_credentials_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'volcengine-key').write_text('volc-key\n')
            (root / 'adapter-token').write_text(TOKEN + '\n')
            config = adapter.load_config({'CREDENTIALS_DIRECTORY': directory, 'TTS_DEFAULT_VOICE': SPEAKER})
            self.assertEqual((config.api_key, config.token, config.default_voice), ('volc-key', TOKEN, SPEAKER))
            self.assertEqual(config.upstream_url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional')
            (root / 'adapter-token').write_text('short\n')
            with self.assertRaises(ValueError):
                adapter.load_config({'CREDENTIALS_DIRECTORY': directory, 'TTS_DEFAULT_VOICE': SPEAKER})
            (root / 'adapter-token').unlink()
            with self.assertRaises(ValueError):
                adapter.load_config({'CREDENTIALS_DIRECTORY': directory, 'TTS_DEFAULT_VOICE': SPEAKER})
        with self.assertRaises(ValueError):
            adapter.load_config({'TTS_DEFAULT_VOICE': SPEAKER})


if __name__ == '__main__':
    unittest.main()
