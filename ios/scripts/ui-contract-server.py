#!/usr/bin/env python3
"""Local wire-contract boundary for the native UI journey. Never contacts a live service."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = json.loads((ROOT / 'contracts/fixtures.json').read_text())
PROJECT = {**FIXTURES['Resource'], 'id': 'project-1', 'name': 'Native UI project', 'kind': 'project'}
THREAD = {**PROJECT, 'id': 'thread-1', 'name': 'Native UI thread', 'kind': 'thread', 'parentId': PROJECT['id']}
RUNS = []

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, value, status=200):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if self.headers.get('Authorization') != 'Bearer native-ui-test':
            return self.reply({'error': {'code': 'UNAUTHORIZED', 'message': 'Test token required'}}, 401)
        routes = {
            '/api/me': {**FIXTURES['Principal'], 'admin': True},
            '/api/resources': [PROJECT, THREAD],
            '/api/bindings': [FIXTURES['SessionBinding']],
            '/api/health': FIXTURES['Health'],
            '/api/runs': RUNS,
        }
        if parsed.path in routes:
            if parsed.path == '/api/runs' and parse_qs(parsed.query).get('threadId') != ['thread-1']:
                return self.reply({'error': {'code': 'SCOPE_REQUIRED', 'message': 'Thread required'}}, 400)
            return self.reply(routes[parsed.path])
        if parsed.path.startswith('/api/context/'):
            return self.reply([FIXTURES['ContextItem']])
        return self.reply({'error': {'code': 'NOT_FOUND', 'message': 'No contract route'}}, 404)

    def do_POST(self):
        if self.headers.get('Authorization') != 'Bearer native-ui-test':
            return self.reply({'error': {'code': 'UNAUTHORIZED', 'message': 'Test token required'}}, 401)
        value = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path == '/api/runs':
            if value.get('projectId') != 'project-1' or value.get('threadId') != 'thread-1' or not value.get('requestId'):
                return self.reply({'error': {'code': 'SCOPE_REQUIRED', 'message': 'Project/thread/request required'}}, 400)
            run = {**FIXTURES['Run'], **value, 'id': 'native-ui-run', 'state': 'completed', 'output': 'Durable native reply'}
            RUNS.append(run)
            return self.reply(run, 202)
        if self.path == '/api/context/search':
            return self.reply(FIXTURES['SearchResult'])
        return self.reply({'error': {'code': 'NOT_FOUND', 'message': 'No contract route'}}, 404)

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=18769)
    args = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    print('Native UI contract server ready on loopback', flush=True)
    server.serve_forever()
