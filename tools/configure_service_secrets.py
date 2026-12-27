#!/usr/bin/env python3
"""Run interactively as Maestro's NAS service user to configure private service credentials."""
import getpass
import json
import os
import pathlib
import sys
import tempfile

if not sys.stdin.isatty():
    raise SystemExit("Este configurador pede segredos em privado e precisa de um terminal: abre um terminal do NAS (Homepage ou SSH) e corre-o lá.")
path = pathlib.Path.home() / ".config" / "maestro" / "services.json"
path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
current = {}
if path.exists():
    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise SystemExit("Recusa ler configuração que não seja privada (0600).")
    current = json.loads(path.read_text())
for name, label in [
    ("MAESTRO_HA_TOKEN", "Novo token Home Assistant"),
    ("MAESTRO_SONARR_API_KEY", "Nova chave Sonarr (opcional, config.xml é alternativa)"),
    ("MAESTRO_RADARR_API_KEY", "Nova chave Radarr (opcional, config.xml é alternativa)"),
]:
    v = getpass.getpass(label + " [Enter: manter]: ").strip()
    if v:
        current[name] = v
fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".services-")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(current, f)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(temp, 0o600)
    os.replace(temp, path)
finally:
    pathlib.Path(temp).unlink(missing_ok=True)
print("Configuração privada guardada. Home Assistant e Media relêem as credenciais nos pedidos; não reinicies o Maestro.")
