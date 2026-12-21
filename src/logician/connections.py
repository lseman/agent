"""Offline management of named OpenAI-compatible connections; credentials stay in env vars."""

import argparse
import json
from pathlib import Path

from .config import EFFORTS, Settings, settings_path, validate_connection


def main(argv, default_state_dir):
    parser = argparse.ArgumentParser(prog='logician connection', description=__doc__)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--state-dir', type=Path, default=default_state_dir)
    actions = parser.add_subparsers(dest='action', required=True)
    actions.add_parser('list')
    save = actions.add_parser('save', aliases=['add'], help='Save or update a connection without activating it')
    save.add_argument('name')
    save.add_argument('--model', required=True)
    save.add_argument('--base-url', required=True)
    save.add_argument('--api-key-env')
    save.add_argument('--effort', choices=EFFORTS)
    window = save.add_mutually_exclusive_group()
    window.add_argument('--context-window', type=int)
    window.add_argument('--clear-context-window', action='store_true', help='Discover the served context limit instead')
    default = actions.add_parser('default', help='Choose the default for new sessions')
    default.add_argument('name', nargs='?')
    default.add_argument('--flat', action='store_true', help='Use legacy flat settings instead of a named connection')
    remove = actions.add_parser('remove')
    remove.add_argument('name')
    args = parser.parse_args(argv)
    path = settings_path(args.config, state_dir=args.state_dir)
    settings = Settings(path)
    try:
        if args.action == 'list':
            data = settings.read()
            print(json.dumps({'active_connection': data.get('active_connection'),
                              'connections': data.get('connections', {})}, indent=2))
            return 0

        def update(data):
            profiles = dict(data.get('connections', {}))
            if args.action in {'save', 'add'}:
                profile = {**profiles.get(args.name, {}), 'model': args.model, 'base_url': args.base_url}
                previous = profiles.get(args.name, {})
                if previous.get('base_url', '').rstrip('/') != args.base_url.rstrip('/'):
                    profile.pop('api_key_env', None)
                for key, value in (('api_key_env', args.api_key_env), ('reasoning_effort', args.effort),
                                   ('context_window', args.context_window)):
                    if value is not None:
                        profile[key] = value
                if args.clear_context_window:
                    profile['context_window'] = None
                profiles[args.name] = validate_connection(profile)
                return {'connections': profiles}
            if args.action == 'default':
                if args.flat == bool(args.name):
                    raise ValueError('Choose a connection name or --flat')
                if not args.flat and args.name not in profiles:
                    raise ValueError(f'Unknown connection: {args.name}')
                return {'active_connection': None if args.flat else args.name}
            if args.name not in profiles:
                raise ValueError(f'Unknown connection: {args.name}')
            if data.get('active_connection') == args.name:
                raise ValueError('Choose another default or default --flat before removing the active connection')
            del profiles[args.name]
            return {'connections': profiles}

        settings.update(update)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print('Connection settings saved. Existing sessions retain their saved connection.')
    return 0
