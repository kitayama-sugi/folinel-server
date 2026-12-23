"""仅在回环地址使用临时内容库、测试身份和独立 Caddy 进程。"""
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer


class Identity(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({'data': {'libraryId': 'a' * 64}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def start(stack, cmd, port, env):
    process = stack.enter_context(subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL))
    stack.callback(process.terminate)
    for _ in range(100):
        if process.poll() is not None:
            raise RuntimeError('测试进程启动失败')
        try:
            socket.create_connection(('127.0.0.1', port), timeout=1).close()
            return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError('测试服务未就绪')


def main(release):
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        api = stack.enter_context(HTTPServer(('127.0.0.1', 0), Identity))
        threading.Thread(target=api.serve_forever, daemon=True).start()
        stack.callback(api.shutdown)
        port = free_port()
        binary = release / 'apps/crdt_sync/bundle/bin/crdt_sync'
        env = dict(PATH=os.environ['PATH'], HOME=temp,
                   CRDT_DATABASE_PATH=f'{temp}/library.sqlite', CRDT_PORT=str(port),
                   CRDT_AUTH_URL=f'http://127.0.0.1:{api.server_port}/identity')
        subprocess.run([binary, 'init'], env=env, check=True)
        subprocess.run([binary, 'check'], env=env, check=True)
        start(stack, [binary], port, env)
        proxy = free_port()
        caddyfile = (release / 'deploy/Caddyfile').read_text()
        api_fragment = '(folinel_api) {'
        snippet = api_fragment + caddyfile.split(api_fragment, 1)[1].split('api.whispera.ink {', 1)[0]
        config = Path(temp) / 'Caddyfile'
        config.write_text('{' + '\n\tadmin off\n\tauto_https off\n}\n' +
                          snippet.replace('127.0.0.1:8790', f'127.0.0.1:{port}')
                          .replace('127.0.0.1:8787', f'127.0.0.1:{api.server_port}') +
                          f'http://127.0.0.1:{proxy} {{\n\tbind 127.0.0.1\n\timport folinel_api\n}}\n')
        start(stack, ['caddy', 'run', '--config', config], proxy, env)
        # 分别验证正文、扩展投影和原生同步路由。
        markdown = 'Folinel 正文接口检查'
        key = 'p1:' + hashlib.sha256(('folinel.markdown.v1\0' + markdown).encode()).hexdigest()
        for route, payload, expected in [('body/put', {'key': key, 'markdown': markdown}, 200),
                                         ('body/get', {'key': key}, 404)]:
            connection = http.client.HTTPConnection('127.0.0.1', proxy, timeout=4)
            stack.callback(connection.close)
            connection.request('POST', '/api/v1/account/library/crdt/' + route,
                               gzip.compress(json.dumps(payload).encode()),
                               {'Authorization': 'Bearer temporary-test', 'Content-Encoding': 'gzip',
                                'Content-Type': 'application/json', 'x-folinel-sync-version': '1'})
            response = stack.enter_context(connection.getresponse())
            assert response.status == expected, f'{route} HTTP {response.status}'
            if route == 'body/put':
                assert json.load(response) == {'key': key}
            # 暂存正文尚未发布，get 不得返回内容。另用未登录请求验证路由确实存在。
            connection = http.client.HTTPConnection('127.0.0.1', proxy, timeout=4)
            stack.callback(connection.close)
            connection.request('POST', '/api/v1/account/library/crdt/' + route, '{}',
                               {'Content-Type': 'application/json', 'x-folinel-sync-version': '1'})
            response = stack.enter_context(connection.getresponse())
            assert response.status == 401, f'{route} 未登录检查 HTTP {response.status}'
        for route, payload in [('pull', {'versionVector': 'AA==', 'paged': True}),
                               ('push', {'changes': []}), ('extension', {'version': 'AA=='}), ('events', None)]:
            connection = http.client.HTTPConnection('127.0.0.1', proxy, timeout=4)
            stack.callback(connection.close)
            connection.request('POST' if payload else 'GET', '/api/v1/account/library/crdt/' + route,
                               json.dumps(payload) if payload else None,
                               {'Authorization': 'Bearer temporary-test', 'Accept-Encoding': 'gzip',
                                'Content-Type': 'application/json', 'x-folinel-sync-version': '1'})
            response = stack.enter_context(connection.getresponse())
            assert response.status == 200 and response.getheader('x-folinel-sync-version') == '1'
            if route == 'extension':
                assert json.load(response) == {'version': 'AA=='}
            elif payload:
                assert json.load(response)['versionVector'] == 'AA=='
            else:
                assert not response.getheader('Content-Encoding')
                assert response.getheader('Content-Type').startswith('text/event-stream')
                assert response.readline().strip() == b': connected'
        print('发布包通过隔离 Caddy 正文接口、推拉和 SSE 首帧检查。')


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())
