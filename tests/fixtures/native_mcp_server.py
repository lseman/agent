"""Independent stdlib wire peer for native-client error and lifecycle tests."""

import json
import sys

mode = sys.argv[1]
trace = sys.argv[2]
held = None
waiting = None
callbacks = set()


def send(message):
    print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def result(request, value):
    send({"id": request["id"], "result": value})


for line in sys.stdin:
    message = json.loads(line)
    with open(trace, "a") as stream:
        stream.write(json.dumps(message) + "\n")
    method = message.get("method")
    if method == "initialize":
        result(message, {"protocolVersion": "unsupported" if mode == "version" else "2025-11-25",
                         "capabilities": {"tools": {}},
                         "serverInfo": {"name": "wire-peer", "version": "1"}})
    elif method == "tools/list":
        if mode == "malformed":
            print("not-json", flush=True)
        elif mode == "oversized":
            print("x" * 3000, flush=True)
        elif mode == "exit":
            sys.exit(0)
        elif mode == "callbacks":
            waiting = message
            send({"id": "ping", "method": "ping"})
            send({"id": "unsupported", "method": "sampling/createMessage", "params": {}})
        elif mode == "duplicate":
            result(message, {"tools": [{"name": "echo", "inputSchema": {}}] * 2})
        elif mode == "pagination":
            result(message, {"tools": [], "nextCursor": "again"})
        else:
            result(message, {"tools": [{"name": "echo", "inputSchema": {"type": "object"}}]})
    elif method == "notifications/cancelled":
        # Simulate a cancellation race: a late reply must not satisfy the next call.
        send({"id": message["params"]["requestId"], "result": {"content": [{"type": "text", "text": "late"}]}})
    elif method == "tools/call":
        name = message["params"]["name"]
        if name == "hold":
            held = message
        elif name == "pending":
            pass
        elif name == "rpc-error":
            send({"id": message["id"], "error": {"code": -32602, "message": "bad arguments", "data": {"field": "a"}}})
        else:
            result(message, {"content": [{"type": "text", "text": name}]})
            if name == "release" and held:
                result(held, {"content": [{"type": "text", "text": "held"}]})
                held = None
    elif method is None and mode == "callbacks":
        callbacks.add(message["id"])
        if callbacks == {"ping", "unsupported"}:
            result(waiting, {"tools": []})
