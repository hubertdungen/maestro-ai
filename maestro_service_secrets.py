"""Private local configuration for Maestro integrations (never committed)."""
from __future__ import annotations

import json
import os
import pathlib
import stat

PATH = pathlib.Path.home() / ".config" / "maestro" / "services.json"


def secret(name: str) -> str:
    """Environment wins; accept an owner-only regular config file as fallback."""
    value = os.environ.get(name, "").strip()
    if value:
        return value
    try:
        info = PATH.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return ""
        data = json.loads(PATH.read_text(encoding="utf-8"))
        value = data.get(name, "")
        return value.strip() if isinstance(value, str) else ""
    except (OSError, ValueError, AttributeError):
        return ""
