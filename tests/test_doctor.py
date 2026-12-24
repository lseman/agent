"""Diagnostics use the real provider against a local server, never execute tools."""

import json
import os
import subprocess
import sys

from test_http_cli import endpoint


def invoke(tmp_path, url, *extra):
    return subprocess.run([sys.executable, '-m', 'logician', 'doctor', '--config',
        str(tmp_path / 'config.json'), '--state-dir', str(tmp_path / 'state'),
        '--model', 'test-model', '--base-url', url, '--json', '--timeout', '2', *extra],
        env={**os.environ, 'OPENAI_API_KEY': 'secret-never-print'},
        capture_output=True, text=True, timeout=15, check=False)


def test_probe_real_stream_and_tool_call_without_execution(tmp_path):
    responses = [[({'content': 'OK'}, 'stop')], [({'tool_calls': [{
        'index': 0, 'id': 'ping', 'type': 'function',
        'function': {'name': 'doctor_ping', 'arguments': '{"value":"OK"}'},
    }]}, 'tool_calls')]]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url, '--probe')
    report = json.loads(result.stdout)
    assert result.returncode == 0, result.stdout + result.stderr
    assert report['ok']
    statuses = {check['name']: check['status'] for check in report['checks']}
    # This test server deliberately doesn't implement the optional catalog/props endpoints.
    assert statuses['endpoint'] == 'warn'
    assert statuses['streaming'] == statuses['tools'] == 'ok'
    assert len(requests) == 2
    assert requests[1]['tools'][0]['function']['name'] == 'doctor_ping'
    assert 'secret-never-print' not in result.stdout + result.stderr
    assert not (tmp_path / 'state' / 'sessions').exists()


def test_default_does_not_request_inference(tmp_path):
    with endpoint([]) as (url, requests):
        result = invoke(tmp_path, url)
    assert not requests
    report = json.loads(result.stdout)
    assert result.returncode == 1  # catalog is unsupported on this fixture
    checks = {check['name']: check for check in report['checks']}
    assert checks['streaming']['status'] == 'skip'
    assert checks['legroom']['status'] == 'skip'


def test_incomplete_stream_fails_without_leaking_partial_text(tmp_path):
    with endpoint([[({'content': 'private server content'}, 'length')],
                   [({'content': 'No tools'}, 'stop')]]) as (url, _):
        result = invoke(tmp_path, url, '--probe')
    assert result.returncode == 1
    assert not json.loads(result.stdout)['ok']
    assert 'private server content' not in result.stdout
    assert 'secret-never-print' not in result.stdout


def test_bad_config_is_structured_and_does_not_leak(tmp_path):
    (tmp_path / 'config.json').write_text('{"api_key": "secret-never-print"}')
    result = invoke(tmp_path, 'http://127.0.0.1:1/v1')
    assert result.returncode == 1
    assert json.loads(result.stdout)['checks'][0]['name'] == 'configuration'
    assert 'secret-never-print' not in result.stdout + result.stderr


def test_timeout_is_validated(tmp_path):
    result = invoke(tmp_path, 'http://127.0.0.1:1/v1', '--timeout', 'nan')
    assert result.returncode == 2


def test_catalog_success_and_authentication_failure(tmp_path):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    paths = []

    class Handler(BaseHTTPRequestHandler):
        status = 200

        def log_message(self, *args):
            pass

        def do_GET(self):
            paths.append(self.path)
            self.send_response(self.status)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'data': [{'id': 'test-model', 'meta': {'n_ctx': 4096}}],
                                        'secret': 'secret-never-print'}).encode())

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f'http://127.0.0.1:{server.server_port}/v1'
        result = invoke(tmp_path, url)
        assert paths.count('/v1/models') == 1
        assert result.returncode == 0, result.stdout
        checks = {c['name']: c for c in json.loads(result.stdout)['checks']}
        assert checks['model']['status'] == checks['endpoint']['status'] == 'ok'
        assert '4096' in checks['context']['detail']
        Handler.status = 401
        result = invoke(tmp_path, url, '--context-window', '4096')
        assert result.returncode == 1
        assert 'authentication denied' in result.stdout
        assert 'secret-never-print' not in result.stdout + result.stderr
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_safe_configuration_hints(tmp_path):
    url = "http://127.0.0.1:1/v1"
    missing = invoke(tmp_path, url, "--connection", "missing")
    assert missing.returncode == 1
    assert "connection list" in missing.stdout
    (tmp_path / "config.json").write_text('{"secret-never-print":}')
    malformed = invoke(tmp_path, url)
    assert malformed.returncode == 1
    assert "line 1, column" in malformed.stdout
    assert "secret-never-print" not in malformed.stdout


def test_legroom_checkout_is_checked_and_reported(tmp_path):
    from test_legroom import package

    checkout = tmp_path / "legroom-checkout"
    package(checkout)
    (tmp_path / "config.json").write_text(json.dumps(
        {"legroom": True, "legroom_path": str(checkout)}))
    with endpoint([]) as (url, _):
        result = invoke(tmp_path, url)
    checks = {check['name']: check for check in json.loads(result.stdout)['checks']}
    assert checks['legroom']['status'] == 'ok'
    assert str(checkout) in checks['legroom']['detail']
    # The broken-free setup must not stop the other diagnostics.
    assert 'endpoint' in checks


def test_invalid_legroom_path_is_reported_without_blocking_checks(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps(
        {"legroom": True, "legroom_path": str(tmp_path / "missing")}))
    with endpoint([]) as (url, _):
        result = invoke(tmp_path, url)
    checks = {check['name']: check for check in json.loads(result.stdout)['checks']}
    assert checks['legroom']['status'] == 'error'
    assert 'checkout' in checks['legroom']['detail']
    assert 'endpoint' in checks
