"""Low-cost real inventory for Station. No inference and no separate daemon."""
from __future__ import annotations

import json
import os
import pathlib
import re
import socket
import subprocess
import threading
import time
import urllib.request
import urllib.error
from maestro_service_secrets import secret

CONTROL_DOMAINS = frozenset(("switch", "light", "input_boolean", "fan"))
# Everything else is shown read-only, even if HA offers a service.
HA_LOCK = threading.RLock()
NAS_LOCK = threading.RLock()
HA_CACHE = {"at": 0.0, "data": None}
NAS_CACHE = {"at": 0.0, "data": None}


def _ha_request(path, body=None):
    token = secret("MAESTRO_HA_TOKEN")
    if not token:
        raise RuntimeError("Home Assistant: configura a credencial privada no NAS.")
    base = os.environ.get("MAESTRO_HA_URL", "http://127.0.0.1:8123").rstrip("/")
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=6) as result:
            return json.loads(result.read())
    except (OSError, ValueError) as exc:
        # Never return a request object, header or response body to the UI.
        raise RuntimeError("Home Assistant indisponível ou autorização recusada.") from exc


def ha_states(force=False):
    with HA_LOCK:
        if not force and HA_CACHE["data"] is not None and time.monotonic() - HA_CACHE["at"] < 10:
            return HA_CACHE["data"]
        items = _ha_request("/api/states")
        if not isinstance(items, list):
            raise RuntimeError("Resposta do Home Assistant inválida.")
        data = {x["entity_id"]: x for x in items if isinstance(x, dict) and isinstance(x.get("entity_id"), str)}
        HA_CACHE.update(at=time.monotonic(), data=data)
        return data


def entities_from_states(states):
    rows = []
    for eid, item in states.items():
        domain = eid.split(".", 1)[0]
        attrs = item.get("attributes") or {}
        state = str(item.get("state") or "unknown")[:120]
        # Person/device_tracker and live cameras can reveal private location or video.
        if domain in ("person", "device_tracker", "camera"):
            continue
        rows.append(dict(entity_id=eid, name=str(attrs.get("friendly_name") or eid)[:160],
                         domain=domain, state=state,
                         unit=str(attrs.get("unit_of_measurement") or "")[:24],
                         controllable=domain in CONTROL_DOMAINS and state in ("on", "off"),
                         last_changed=str(item.get("last_changed") or "")[:80]))
    return sorted(rows, key=lambda x: (not x["controllable"], x["domain"], x["name"].casefold()))


def home_snapshot():
    try:
        return {"ok": True, "entities": entities_from_states(ha_states()), "checked_at": time.time()}
    except RuntimeError as exc:
        return {"ok": False, "error": str(exc), "entities": []}


def home_action(entity_id, action, expected_state=None):
    """User-authorized, exact single-entity on/off only; revalidate actual state."""
    if not re.fullmatch(r"[a-z0-9_]+\.[a-z0-9_]+", entity_id or ""):
        raise ValueError("Identificador de entidade inválido.")
    domain = entity_id.split(".", 1)[0]
    if domain not in CONTROL_DOMAINS or action not in ("turn_on", "turn_off", "toggle"):
        raise ValueError("Ação não permitida nesta entidade.")
    with HA_LOCK:
        state = (ha_states(force=True).get(entity_id) or {}).get("state")
        if state not in ("on", "off"):
            raise ValueError("Entidade indisponível, removida ou sem estado on/off.")
        if expected_state is not None and state != expected_state:
            raise ValueError("O estado mudou no Home Assistant. Atualiza antes de atuar.")
        target = ("turn_off" if state == "on" else "turn_on") if action == "toggle" else action
        _ha_request(f"/api/services/{domain}/{target}", {"entity_id": entity_id})
        HA_CACHE.update(at=0.0, data=None)
        return {"ok": True, "entity_id": entity_id, "requested": target}


def _docker():
    proc = subprocess.run(["docker", "ps", "-a", "--format", "{{json .}}"],
                          capture_output=True, text=True, timeout=12, check=True)
    return [{"name": str(x.get("Names", ""))[:100], "state": str(x.get("State", ""))[:30],
             "status": str(x.get("Status", ""))[:140], "image": str(x.get("Image", ""))[:140]}
            for line in proc.stdout.splitlines() if line.strip() for x in (json.loads(line),)]


def _storage():
    p = subprocess.run(["findmnt", "--json", "--list", "--output", "TARGET,SOURCE,FSTYPE"],
                       capture_output=True, text=True, timeout=8, check=True)
    rows = []
    for item in json.loads(p.stdout).get("filesystems", []):
        target, source, fs = item.get("target", ""), item.get("source", ""), item.get("fstype", "")
        if not target or (target != "/" and not source.startswith("/dev/") and fs not in ("zfs", "btrfs")):
            continue
        # Avoid blocking on network, virtual and container bind mounts.
        if target != "/" and not target.startswith(("/srv/", "/mnt/", "/media/", "/home/")):
            continue
        s = os.statvfs(target)
        total = s.f_blocks * s.f_frsize
        available = s.f_bavail * s.f_frsize
        if total:
            rows.append(dict(mount=target, filesystem=fs, total=total, available=available,
                             used=max(0, (s.f_blocks-s.f_bfree)*s.f_frsize)))
    return sorted(rows, key=lambda x: x["mount"])


def _host():
    fields = {}
    for line in pathlib.Path("/proc/meminfo").read_text().splitlines():
        key, val = line.split(":", 1)
        if key in ("MemTotal", "MemAvailable"):
            fields[key] = int(val.split()[0]) * 1024
    return dict(hostname=socket.gethostname(), memory_total=fields.get("MemTotal"),
                memory_available=fields.get("MemAvailable"), load_1m=os.getloadavg()[0],
                uptime_seconds=float(pathlib.Path("/proc/uptime").read_text().split()[0]))


def nas_snapshot():
    with NAS_LOCK:
        if NAS_CACHE["data"] is not None and time.monotonic() - NAS_CACHE["at"] < 30:
            return NAS_CACHE["data"]
        data = {"checked_at": time.time(), "errors": {}}
        for key, probe, fallback in (("containers", _docker, []), ("storage", _storage, []), ("host", _host, {})):
            try:
                data[key] = probe()
            except (OSError, subprocess.SubprocessError, ValueError):
                data[key] = fallback
                data["errors"][key] = "Telemetria indisponível."
        NAS_CACHE.update(at=time.monotonic(), data=data)
        return data
