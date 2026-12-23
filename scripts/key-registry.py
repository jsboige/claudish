#!/usr/bin/env python3
"""Who holds which inbound key of the hub, and does the registry still say what the hub applies (#1745).

The registry is a JSON file in the shared folder, beside the vault: family, holders, scope, delivery and a
fingerprint (sha256, 12 characters) per key. Never a value: this script reads the config, hashes, and prints
names. `--record` writes what the config says (scope, concurrency, fingerprint) and keeps what only a person
knows (family, holders, delivered, rotation), which are filled in by hand.

Exit 0: the registry and the hub agree. 1: a gap, and each one is named. 2: a file could not be read."""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

CONFIG = 'D:/claudish-shadow/config/config.json'
SHARED = 'claudish-keys/registry.json'
MEASURED = ('allowModels', 'maxConcurrency', 'sha256')
BY_HAND = ('family', 'holders', 'delivered', 'rotation')


def fingerprint(entry, api_keys):
    """The hub expands `${NAME}` from `apiKeys` first, then from its own environment, which is not readable here."""
    value = entry['key']
    if value.startswith('${') and value.endswith('}'):
        value = api_keys.get(value[2:-1])
    return hashlib.sha256(value.encode()).hexdigest()[:12] if value else 'in the container environment'


def measured(config):
    return {name: {'allowModels': sorted(entry['allowModels']), 'maxConcurrency': entry.get('maxConcurrency'),
                   'sha256': fingerprint(entry, config.get('apiKeys', {}))}
            for name, entry in config['inboundKeys'].items()}


def gaps(live, registry):
    found = [f'{name}: on the hub, not in the registry' for name in sorted(live.keys() - registry.keys())]
    found += [f'{name}: in the registry, no longer on the hub' for name in sorted(registry.keys() - live.keys())]
    for name in sorted(live.keys() & registry.keys()):
        row = registry[name]
        found += [f'{name}: {field} is {live[name][field]} on the hub, {row.get(field)} in the registry'
                  for field in MEASURED if live[name][field] != row.get(field)]
        found += [f'{name}: no {field}' for field in ('family', 'holders') if not row.get(field)]
    return found


def record(live, registry):
    """A key gone from the hub leaves the registry too: the file lists what opens a door today."""
    return {name: {**{field: registry.get(name, {}).get(field, '') for field in BY_HAND}, **live[name]}
            for name in sorted(live)}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--config', default=CONFIG)
    parser.add_argument('--registry', default=os.path.join(os.environ.get('ROOSYNC_SHARED_PATH', '.'), SHARED))
    parser.add_argument('--record', action='store_true', help='write the scope and fingerprint the hub has now')
    args = parser.parse_args()
    path = Path(args.registry)
    try:
        live = measured(json.loads(Path(args.config).read_text(encoding='utf-8')))
        registry = json.loads(path.read_text(encoding='utf-8')) if path.exists() or not args.record else {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        # The type alone: a message could quote the text it failed on.
        print(f'unreadable: {type(error).__name__}', file=sys.stderr)
        return 2
    if args.record:
        registry = record(live, registry)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(registry, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    found = gaps(live, registry)
    print('\n'.join(found) or f'{len(live)} keys, the registry and the hub agree')
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main())
