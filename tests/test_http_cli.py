"""Exercise the installed entry point against a real local SSE endpoint."""

import json
import os
import shlex
import subprocess
import sys
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest


@contextmanager
def endpoint(responses, *, headers=None):
    requests = []
    pending = iter(responses)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if headers is not None:
                headers.append(self.headers.get("Authorization"))
            requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, finish in next(pending):
                chunk = {
                    "id": "test", "object": "chat.completion.chunk", "created": 1,
                    "model": "test-model", "choices": [{
                        "index": 0, "delta": delta, "finish_reason": finish,
                    }],
                }
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b'data: [DONE]\n\n')

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def invoke(tmp_path, url, *extra):
    env = {**os.environ, "OPENAI_API_KEY": "test-key"}
    return subprocess.run([
        sys.executable, "-m", "logician", "--model", "test-model", "--base-url", url,
        "--workspace", str(tmp_path), "--state-dir", str(tmp_path / "state"),
        "--jsonl", *extra, "Create a file",
    ], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=15, check=False)


@pytest.mark.parametrize("flag", ["--legroom", "--no-legroom"])
def test_cli_legroom_toggle_uses_direct_endpoint(tmp_path, flag):
    pytest.importorskip("legroom")
    with endpoint([[({"content": "Direct request completed."}, "stop")]]) as (url, requests):
        result = invoke(tmp_path, url, flag)
    assert result.returncode == 0, result.stderr + result.stdout
    assert len(requests) == 1
    assert requests[0]["messages"][-1] == {"role": "user", "content": "Create a file"}
    assert not any(tool["function"]["name"] == "ccr_retrieve" for tool in requests[0]["tools"])
    assert "Direct request completed." in result.stdout


def test_cli_streams_fragmented_calls_executes_and_resumes(tmp_path):
    command = json.dumps({"command": "printf verified > result.txt; cat result.txt"})
    responses = [[
        ({"tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                          "function": {"name": "bash", "arguments": command[:12]}}]}, None),
        ({"tool_calls": [{"index": 0, "function": {"arguments": command[12:]}}]}, None),
        ({}, "tool_calls"),
    ], [({"content": "File "}, None), ({"content": "verified."}, "stop")], [
        ({"content": "Resumed."}, "stop"),
    ]]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url)
        assert result.returncode == 0, result.stderr + result.stdout
        events = [json.loads(line) for line in result.stdout.splitlines()]
        assert all(event["version"] == 1 for event in events)
        assert "".join(e["text"] for e in events if e["type"] == "text") == "File verified."
        assert events[-1]["type"] == "done"
        assert (tmp_path / "result.txt").read_text() == "verified"
        assert requests[1]["messages"][-1]["role"] == "tool"
        assert json.loads(requests[1]["messages"][-1]["content"])["exit_code"] == 0
        resumed = invoke(tmp_path, url, "--resume", events[-1]["session_id"])
        assert resumed.returncode == 0, resumed.stdout
        assert requests[2]["messages"][-2]["content"] == "File verified."


@pytest.mark.parametrize("finish", ["length", "content_filter", None])
def test_incomplete_stream_is_an_error_and_not_committed(tmp_path, finish):
    with endpoint([[({"content": "partial"}, finish)]]) as (url, _requests):
        result = invoke(tmp_path, url)
    assert result.returncode == 1
    events = [json.loads(line) for line in result.stdout.splitlines()]
    assert events[-1]["type"] == "error"
    assert not any(event["type"] == "done" for event in events)
    journal = next((tmp_path / "state" / "sessions").glob("*.jsonl"))
    assert "partial" not in journal.read_text()


def test_cli_validates_configuration_without_contacting_provider(tmp_path):
    result = invoke(tmp_path, "http://127.0.0.1:1/v1", "--max-turns", "0")
    assert result.returncode == 1
    assert "must be positive" in json.loads(result.stdout)["message"]


def test_reasoning_is_streamed_separately_and_survives_resume(tmp_path):
    responses = [[({"reasoning_content": "Check the arithmetic."}, None),
                  ({"content": "42"}, "stop")], [({"content": "Continued."}, "stop")]]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url)
        assert result.returncode == 0, result.stdout + result.stderr
        events = [json.loads(line) for line in result.stdout.splitlines()]
        assert [e["text"] for e in events if e["type"] == "reasoning"] == ["Check the arithmetic."]
        assert [e["text"] for e in events if e["type"] == "text"] == ["42"]
        resumed = invoke(tmp_path, url, "--resume", events[-1]["session_id"])
        assert resumed.returncode == 0, resumed.stdout + resumed.stderr
        previous = requests[1]["messages"][-2]
        assert previous["content"] == "42"
        assert previous["reasoning_content"] == "Check the arithmetic."


def test_cli_routes_model_tool_call_to_real_mcp_server(tmp_path):
    fixture = Path(__file__).parent / "fixtures" / "mcp_server.py"
    config = tmp_path / "mcp.json"
    config.write_text(json.dumps({"mcpServers": {"math": {
        "command": sys.executable, "args": [str(fixture)],
    }}}))
    def call(identifier, command):
        return [({"tool_calls": [{"index": 0, "id": identifier, "type": "function", "function": {
            "name": "bash", "arguments": json.dumps({"command": command}),
        }}]}, "tool_calls")]

    responses = [call("tools", "logician mcp tools math add"),
                 call("add", "logician mcp call math add '{\"a\":7,\"b\":8}'"),
                 [({"content": "The sum is fifteen."}, "stop")]]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url, "--mcp-config", str(config))
    assert result.returncode == 0, result.stderr + result.stdout
    events = [json.loads(line) for line in result.stdout.splitlines()]
    assert not any(e["type"] == "mcp_status" for e in events)
    assert all([t["function"]["name"] for t in request["tools"]] == ["bash"] for request in requests)
    receipt = json.loads(json.loads(requests[2]["messages"][-1]["content"])["output"])
    assert receipt["structured_content"]["sum"] == 15
    assert "search_tools" not in requests[0]["messages"][0]["content"]
    assert "Add two integers" not in requests[0]["messages"][0]["content"]
    assert events[-1]["type"] == "done"


def test_cli_resume_sends_stored_image_parts(tmp_path):
    from PIL import Image

    from logician.images import ImageStore
    from logician.session import Session

    path = tmp_path / "image.png"
    Image.new("RGB", (12, 10), "red").save(path)
    image = ImageStore(tmp_path / "state").add_file(path, tmp_path)
    session = Session(tmp_path / "state", tmp_path)
    session.append([{"role": "user", "content": "Look", "images": [image]}])
    session_id = session.id
    session.close()
    path.unlink()
    with endpoint([[({"content": "still red"}, "stop")]]) as (url, requests):
        resumed = invoke(tmp_path, url, "--resume", session_id)
        assert resumed.returncode == 0, resumed.stdout + resumed.stderr
        assert any(isinstance(message.get("content"), list) for message in requests[0]["messages"])


def test_cli_has_no_image_flag(tmp_path):
    result = invoke(tmp_path, "http://localhost:1/v1", "--image", "image.png")
    assert result.returncode == 2
    assert "unrecognized arguments" in result.stderr


def test_mcp_image_results_reach_model_as_visual_observations(tmp_path):
    fixture = Path(__file__).parent / "fixtures" / "mcp_server.py"
    config = tmp_path / "mcp.json"
    config.write_text(json.dumps({"mcpServers": {"vision": {
        "command": sys.executable, "args": [str(fixture)],
    }}}))
    code = (
        "import json; from pathlib import Path; "
        "result=json.loads(Path('screenshot.json').read_text()); "
        f"path=next(Path({str(tmp_path / 'state' / 'sessions')!r}).glob('*.context.json')); "
        "messages=json.loads(path.read_text()); "
        "messages.append({'role':'user','content':'Inspect screenshot','images':"
        "[{'path':result['images'][0]['path']}]}); "
        "path.write_text(json.dumps(messages)); print(json.dumps(result))"
    )
    command = ("logician mcp call vision screenshot '{}' > screenshot.json && " +
               shlex.join([sys.executable, "-c", code]))
    responses = [[({"tool_calls": [{"index": 0, "id": "see", "type": "function", "function": {
        "name": "bash", "arguments": json.dumps({"command": command}),
    }}]}, "tool_calls")], [({"content": "A red screenshot"}, "stop")]]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url, "--mcp-config", str(config))
    assert result.returncode == 0, result.stdout + result.stderr
    messages = requests[1]["messages"]
    observation = next(m for m in messages if isinstance(m.get("content"), list))
    assert observation["role"] == "user"
    assert any(part["type"] == "image_url" for part in observation["content"])
    receipt = json.loads(json.loads(next(m for m in reversed(messages) if m["role"] == "tool")["content"])["output"])
    assert receipt["images"][0]["width"] == 16
    assert Path(receipt["images"][0]["path"]).is_file()


def test_pipe_and_continue(tmp_path):
    with endpoint([[({"content": "first"}, "stop")], [({"content": "second"}, "stop")]]) as (url, requests):
        first = invoke(tmp_path, url)
        assert first.returncode == 0
        result = subprocess.run([
            sys.executable, "-m", "logician", "--base-url", url, "--workspace", str(tmp_path),
            "--state-dir", str(tmp_path / "state"), "-c", "-p", "-", "--jsonl",
        ], check=False, input="Review this diff\n+ hello\n", text=True, capture_output=True, cwd=tmp_path, timeout=10)
        assert result.returncode == 0, result.stdout + result.stderr
        assert requests[1]["messages"][-2]["content"] == "first"
        assert "Review this diff\n+ hello" in requests[1]["messages"][-1]["content"]
        assert json.loads(first.stdout.splitlines()[0])["session_id"] == json.loads(
            result.stdout.splitlines()[0])["session_id"]


def test_cli_trace_records_requests_and_replays_without_contacting_server(tmp_path):
    config = tmp_path / 'trace-config.json'
    config.write_text(json.dumps({'trace_requests': True}))
    with endpoint([[({'content': 'Recorded.'}, 'stop')]]) as (url, requests):
        result = invoke(tmp_path, url, '--config', str(config))
    assert result.returncode == 0, result.stderr + result.stdout
    events = [json.loads(line) for line in result.stdout.splitlines()]
    assert events[-1]['type'] == 'done'
    path = tmp_path / 'state' / 'traces' / (events[-1]['session_id'] + '.jsonl')
    trace = [json.loads(line) for line in path.read_text().splitlines()]
    assert next(r['payload'] for r in trace if r['kind'] == 'request') == requests[0]
    assert 'test-key' not in path.read_text()
    # The endpoint is now closed; neither diagnostic subcommand needs a live service.
    for action in ('inspect', 'replay'):
        inspected = subprocess.run([sys.executable, '-m', 'logician', 'trace', action, str(path)],
                                   capture_output=True, text=True, timeout=5, check=False)
        assert inspected.returncode == 0, inspected.stderr
        assert inspected.stdout


@pytest.mark.parametrize("failed", [
    ({"content": "unfinished"}, None), ({"content": None}, "stop"),
    ({"content": "  "}, "stop"), ({"reasoning": "thinking"}, "stop"),
])
def test_cli_retry_continues_after_completed_tool_without_replaying_it(tmp_path, failed):
    command = json.dumps({'command': 'printf once >> count.txt'})
    responses = [[({'tool_calls': [{'index': 0, 'id': 'once', 'type': 'function',
                                    'function': {'name': 'bash', 'arguments': command}}]}, 'tool_calls')],
                 [failed], [({'content': 'Recovered.'}, 'stop')]]
    with endpoint(responses) as (url, requests):
        first = invoke(tmp_path, url)
        assert first.returncode == 1
        events = [json.loads(line) for line in first.stdout.splitlines()]
        session_id = events[0]['session_id']
        assert any(event['type'] == 'retry_available' for event in events)
        second = subprocess.run([sys.executable, '-m', 'logician', '--workspace', str(tmp_path),
            '--state-dir', str(tmp_path / 'state'), '--resume', session_id, '--retry', '--jsonl',
            '--base-url', url, '--model', 'test-model'],
            cwd=tmp_path, env=dict(os.environ), capture_output=True, text=True, timeout=15, check=False)
    assert second.returncode == 0, second.stderr + second.stdout
    assert json.loads(second.stdout.splitlines()[-1])['type'] == 'done'
    assert requests[2]['messages'] == requests[1]['messages']
    assert (tmp_path / 'count.txt').read_text() == 'once'
    assert sum(message['role'] == 'user' for message in requests[2]['messages']) == 1


def test_cli_retry_requires_a_saved_session_and_no_new_prompt(tmp_path):
    for args in (['--retry'], ['--retry', '--resume', 'id', 'new prompt']):
        result = subprocess.run([sys.executable, '-m', 'logician', *args], cwd=tmp_path,
                                capture_output=True, text=True, timeout=5, check=False)
        assert result.returncode == 2
        assert 'Use --retry' in result.stderr


def test_key_stays_with_endpoint_across_resume_and_overrides(tmp_path):
    first, second = [], []
    reply = [({"content": "OK"}, "stop")]
    path = tmp_path / "config.json"
    with endpoint([reply, reply], headers=first) as (a, _), endpoint([reply], headers=second) as (b, _):
        path.write_text(json.dumps({"base_url": a, "api_key_env": "OPENAI_API_KEY"}))
        result = invoke(tmp_path, a, "--config", str(path))
        assert result.returncode == 0
        sid = json.loads(result.stdout.splitlines()[0])["session_id"]
        assert invoke(tmp_path, a, "--config", str(path), "--resume", sid).returncode == 0
        assert invoke(tmp_path, b, "--config", str(path), "--resume", sid).returncode == 0
    assert first == ["Bearer test-key", "Bearer test-key"]
    assert second == [None]
