#!/usr/bin/env python3
"""Check local service credentials without printing values; audit portal rotation."""
import argparse
import json
import os
import pathlib
import stat
import sys
import urllib.error
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from maestro_service_secrets import secret, PATH

AUDIT = PATH.with_name('services-revocation.json')
SERVICES = (
    ('HA', 'MAESTRO_HA_TOKEN', 8123, '/api/', 'Authorization'),
    ('RADARR', 'MAESTRO_RADARR_API_KEY', 7878, '/api/v3/system/status', 'X-Api-Key'),
    ('SONARR', 'MAESTRO_SONARR_API_KEY', 8989, '/api/v3/system/status', 'X-Api-Key'),
)


def probe(value, port, path, header):
    if not value:
        return 'missing'
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', headers={
        header: ('Bearer ' if header == 'Authorization' else '') + value})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError:
        return 'unreachable'


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--record-current', action='store_true', help='Record private pre-rotation values once (0600)')
    ap.add_argument('--check-rotation', action='store_true', help='Require new credentials to work and recorded credentials to return 401/403')
    args = ap.parse_args()
    current = {key: secret(key) for _, key, *_ in SERVICES}
    if args.record_current:
        if not all(current.values()):
            sys.exit('Incomplete private configuration; nothing recorded.')
        AUDIT.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            fd = os.open(AUDIT, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            print('Private revocation baseline already exists; preserved.')
        else:
            with os.fdopen(fd, 'w') as stream:
                json.dump(current, stream)
            print('Private revocation baseline recorded (0600).')
    recorded = {}
    if args.check_rotation:
        try:
            info = AUDIT.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                sys.exit('Revocation baseline must be owner-only (0600).')
            recorded = json.loads(AUDIT.read_text())
        except (OSError, ValueError):
            sys.exit('No valid private revocation baseline.')
    ok = True
    for label, key, port, path, header in SERVICES:
        status = probe(current[key], port, path, header)
        row = dict(service=label, credential='***', current_http=status)
        passed = status == 200
        if args.check_rotation:
            legacy = probe(recorded.get(key), port, path, header)
            row.update(legacy_credential='***', legacy_http=legacy, changed=bool(recorded.get(key)) and current[key] != recorded[key])
            passed = passed and row['changed'] and legacy in (401, 403)
        ok = ok and passed
        print(json.dumps(row))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
