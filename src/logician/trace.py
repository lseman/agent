"""Opt-in, bounded diagnostics. Replay reads records; it never runs an agent or shell."""

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

VERSION = 1
RECORD_LIMIT = 4 * 1024 * 1024
DEFAULT_LIMIT = 32 * 1024 * 1024
_SECRET_KEY = re.compile(r"(?:^|[_-])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|"
                         r"authorization|password|secret|credential)s?$", re.IGNORECASE)
_AUTH = re.compile(r"(?i)(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+")


def endpoint_url(url):
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc.rsplit('@', 1)[-1], parts.path, '', ''))


class Trace:
    def __init__(self, path, *, secrets=(), limit=DEFAULT_LIMIT, emit=None):
        self.path = Path(path)
        self.secrets = tuple(secret for secret in secrets if secret and secret != 'local')
        self.limit = limit
        self.emit = emit or (lambda *args, **kwargs: None)
        self.disabled = False
        self.pending = set()
        self._prepared = False

    def _redact(self, value):
        if isinstance(value, dict):
            return {key: '[redacted]' if _SECRET_KEY.search(key) else self._redact(item)
                    for key, item in value.items()}
        if isinstance(value, list):
            return [self._redact(item) for item in value]
        if isinstance(value, str):
            if value.startswith('data:image/'):
                return '[image data omitted]'
            for secret in self.secrets:
                value = value.replace(secret, '[redacted]')
            value = _AUTH.sub(r'\1[redacted]', value)
            # Tool argument JSON is a string on the wire. Redact its structured fields too.
            if value.lstrip().startswith(('{', '[')):
                try:
                    parsed = json.loads(value)
                except (ValueError, RecursionError):
                    pass
                else:
                    redacted = self._redact(parsed)
                    if redacted != parsed:
                        return json.dumps(redacted, ensure_ascii=False)
            return value
        return value

    @staticmethod
    def _trim_torn_tail(stream):
        end = stream.seek(0, os.SEEK_END)
        while end:
            start = max(0, end - 8192)
            stream.seek(start)
            data = stream.read(end - start)
            newline = data.rfind(b'\n')
            if newline >= 0:
                stream.truncate(start + newline + 1)
                return
            end = start
        stream.truncate(0)

    def _disable(self, reason):
        self.disabled = True
        self.pending.clear()
        self.emit('trace_warning', message=reason)

    def record(self, kind, **data):
        if self.disabled:
            return
        try:
            record = self._redact({'version': VERSION, 'kind': kind, 'at': time.time(), **data})
            encoded = (json.dumps(record, ensure_ascii=False, allow_nan=False) + '\n').encode()
            if len(encoded) > RECORD_LIMIT:
                record = {'version': VERSION, 'kind': kind, 'at': record['at'],
                          'request_id': data.get('request_id'), 'omitted': True,
                          'reason': 'record exceeds 4 MiB'}
                encoded = (json.dumps(record) + '\n').encode()
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            flags = os.O_CREAT | os.O_APPEND | os.O_RDWR | os.O_NOFOLLOW
            with os.fdopen(os.open(self.path, flags, 0o600), 'a+b') as stream:
                os.fchmod(stream.fileno(), 0o600)
                if not self._prepared:
                    self._trim_torn_tail(stream)
                    self._prepared = True
                if os.fstat(stream.fileno()).st_size + len(encoded) > self.limit:
                    self._disable('Request trace reached its size limit; execution continues without tracing.')
                    return
                stream.write(encoded)
        except (OSError, ValueError, TypeError, RecursionError):
            self._disable('Request trace could not be written; execution continues without tracing.')

    def request(self, payload, *, endpoint, settings):
        if self.disabled:
            return None
        request_id = uuid4().hex
        self.pending.add(request_id)
        self.record('request', request_id=request_id, endpoint=endpoint_url(endpoint),
                    settings=settings, payload=payload)
        return request_id

    def finish(self, request_id, *, status, **data):
        if request_id not in self.pending:
            return
        self.pending.remove(request_id)
        self.record('response', request_id=request_id, status=status, **data)


def records(path):
    """Ignore only a torn final append; reject malformed or oversized complete records."""
    with Path(path).open('rb') as stream:
        while line := stream.readline(RECORD_LIMIT + 1):
            if len(line) > RECORD_LIMIT:
                raise ValueError('Trace record exceeds 4 MiB')
            if not line.endswith(b'\n'):
                break
            value = json.loads(line)
            if not isinstance(value, dict) or value.get('version') != VERSION or not isinstance(value.get('kind'), str):
                raise ValueError('Unsupported trace record')
            yield value


def replay(path):
    """Yield recorded observations only, including tool calls as inert JSON data."""
    yield from records(path)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='logician trace',
        description='Inspect or replay local request diagnostics without running commands')
    parser.add_argument('action', choices=('inspect', 'replay'))
    parser.add_argument('path', type=Path)
    args = parser.parse_args(argv)
    try:
        if args.action == 'replay':
            for record in replay(args.path):
                print(json.dumps(record, ensure_ascii=False))
        else:
            counts, pending, omitted = {}, set(), 0
            for record in records(args.path):
                kind = record['kind']
                counts[kind] = counts.get(kind, 0) + 1
                omitted += bool(record.get('omitted'))
                if kind == 'request':
                    pending.add(record.get('request_id'))
                elif kind == 'response':
                    pending.discard(record.get('request_id'))
            print(json.dumps({'records': counts, 'incomplete_requests': len(pending), 'omitted_records': omitted}))
    except (OSError, ValueError) as error:
        print(f'Trace: {error}', file=sys.stderr)
        return 1
    return 0
