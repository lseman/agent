"""Bounded connection diagnostics; inference is opt-in and tools are never executed."""

import argparse
import asyncio
import json
import math
from dataclasses import replace

from .config import Config, credential_env, validate_connection
from .provider import Provider

PING_TOOL = {
    "type": "function",
    "function": {
        "name": "doctor_ping",
        "description": "A diagnostic no-op. Call with value OK.",
        "parameters": {
            "type": "object",
            "properties": {"value": {"type": "string", "enum": ["OK"]}},
            "required": ["value"],
            "additionalProperties": False,
        },
    },
}


def failure(error):
    # Server bodies and exception messages can contain credentials or echoed prompts.
    status = getattr(error, 'status', None)
    response = getattr(error, 'response', None)
    status = status or getattr(response, 'status_code', None)
    if status in (401, 403):
        return f'HTTP {status}: authentication denied; check the credential environment variable'
    if status:
        return f'HTTP {status}: check the endpoint and server configuration'
    if isinstance(error, TimeoutError):
        return 'Timed out; check endpoint reachability or increase --timeout'
    return f'{type(error).__name__}: check endpoint reachability and protocol compatibility'


async def diagnose(config, *, probe=False, timeout=15):
    checks = []

    def add(name, status, detail):
        checks.append({'name': name, 'status': status, 'detail': detail})

    validate_connection({'model': config.model, 'base_url': config.base_url})
    add('configuration', 'ok', f'Connection: {config.connection or "flat settings"}')
    env = credential_env(config.base_url, config.api_key_env)
    if not env:
        add('credentials', 'skip', 'No key sent. For authenticated endpoints set api_key_env on this connection.')
    elif config.api_key:
        add('credentials', 'ok', 'Credential environment variable is set')
    else:
        add('credentials', 'warn', 'Set the configured API key environment variable before starting Logician.')
    legroom_enabled = getattr(config, "legroom", False)
    if legroom_enabled:
        from .legroom import load as load_legroom
        source = str(getattr(config, "legroom_path", None) or "installed package")
        try:
            load_legroom(getattr(config, "legroom_path", None))
            add("legroom", "ok", f"Compression available from {source}")
        except (ImportError, AttributeError, ValueError) as error:
            add("legroom", "error", str(error))
    else:
        add("legroom", "skip", "Legroom compression is disabled")
    # Diagnostics never compress, so a broken Legroom setup cannot block other checks.
    config = replace(config, legroom=False, request_max_retries=0, retry_budget_s=0,
                     stream_idle_timeout_s=timeout, trace_requests=False)
    provider = Provider(config)
    catalog = []
    try:
        try:
            async with asyncio.timeout(timeout):
                catalog = await provider.catalog(timeout=timeout)
                models = {item['id'] for item in catalog}
            add('endpoint', 'ok', 'Model catalog responded')
            add('model', 'ok' if config.model in models else 'warn',
                'Selected model is listed' if config.model in models else
                'Selected model is absent from the catalog; aliases may still work')
        except Exception as error:  # noqa: BLE001 -- diagnostic boundary, continue independent checks.
            add('endpoint', 'warn' if probe else 'error', failure(error))
        try:
            async with asyncio.timeout(timeout):
                await provider.initialize(catalog=catalog)
            if provider.context_limit:
                source = "configured" if config.context_window else "discovered"
                add("context", "ok", f"{provider.context_limit} tokens ({source})")
            else:
                add("context", "warn", "Context limit unknown. Set --context-window if needed.")
        except Exception as error:  # noqa: BLE001 -- diagnostic boundary.
            add('context', 'warn', failure(error))
        if probe:
            async def complete(messages, tools):
                async with asyncio.timeout(timeout):
                    return await provider.complete(messages, tools, lambda *a, **kw: None)

            try:
                message = await complete([{'role': 'user', 'content': 'Reply with OK.'}], [])
                if not message.get('content') or message.get('tool_calls'):
                    raise ValueError('Expected text')
                add('streaming', 'ok', 'Completed a streamed text response')
            except Exception as error:  # noqa: BLE001 -- diagnostic boundary.
                add('streaming', 'error', failure(error))
            try:
                message = await complete([{'role': 'user', 'content':
                    'Call doctor_ping with value OK. Do not reply with text.'}], [PING_TOOL])
                calls = message.get('tool_calls', [])
                valid = len(calls) == 1 and calls[0]['function']['name'] == 'doctor_ping'
                valid = valid and json.loads(calls[0]['function']['arguments']) == {'value': 'OK'}
                add('tools', 'ok' if valid else 'warn',
                    'Received a valid tool call; nothing was executed' if valid else
                    'Model did not return the requested tool call; support is unconfirmed')
            except Exception as error:  # noqa: BLE001 -- diagnostic boundary.
                add('tools', 'error', failure(error))
        else:
            add('streaming', 'skip', 'Use --probe to make model requests and check streaming and tool calls')
    finally:
        await provider.close()
    return {'ok': not any(check['status'] == 'error' for check in checks), 'checks': checks}


def main(argv, default_state_dir):
    from .cli import add_connection_arguments

    parser = argparse.ArgumentParser(prog='logician doctor', description=__doc__)
    add_connection_arguments(parser, default_state_dir)
    parser.add_argument('--probe', action='store_true', help='Make two small inference requests (may incur charges)')
    parser.add_argument('--timeout', type=float, default=15, help='Seconds per diagnostic operation (default: 15)')
    parser.add_argument('--json', action='store_true', help='Emit a structured report')
    args = parser.parse_args(argv)
    if not math.isfinite(args.timeout) or not 0 < args.timeout <= 300:
        parser.error('--timeout must be greater than 0 and at most 300')
    try:
        report = asyncio.run(diagnose(Config.load(args), probe=args.probe, timeout=args.timeout))
    except KeyboardInterrupt:
        return 130
    except Exception as error:  # noqa: BLE001 -- CLI boundary; never print raw configuration or secrets.
        detail = 'Check configuration and selected connection'
        if isinstance(error.__cause__, json.JSONDecodeError):
            cause = error.__cause__
            detail = f'Invalid configuration JSON at line {cause.lineno}, column {cause.colno}'
        elif str(error).startswith('Unknown connection:'):
            detail = 'Unknown connection. Run logician connection list to see saved names.'
        elif isinstance(error, OSError):
            detail = 'Cannot access settings. Check --config and file permissions.'
        report = {'ok': False, 'checks': [{'name': 'configuration', 'status': 'error',
                  'detail': detail}]}
    if args.json:
        print(json.dumps(report))
    else:
        for check in report['checks']:
            print(f"[{check['status'].upper()}] {check['name']}: {check['detail']}")
    return 0 if report['ok'] else 1
