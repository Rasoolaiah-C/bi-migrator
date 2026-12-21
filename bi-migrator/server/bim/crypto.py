"""Secrets at rest (t2p: "secrets in crypto").

Connection and MCP secrets are encrypted with a Fernet key kept in the data folder. They are only
decrypted in the backend, to put into an MCP server's environment for one run. They are never
returned by the API and never written into prompts or MCP config files.
"""

from __future__ import annotations

import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken


class SecretBox:
    def __init__(self, key_file: Path):
        key_file.parent.mkdir(parents=True, exist_ok=True)
        if not key_file.exists():
            # Exclusive create so two processes starting together can't write different keys.
            try:
                fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as f:
                    f.write(Fernet.generate_key())
            except FileExistsError:
                pass
        self._fernet = Fernet(key_file.read_bytes().strip())

    def seal(self, value: str | None) -> bytes | None:
        return self._fernet.encrypt(value.encode()) if value else None

    def open(self, token: bytes | None) -> str | None:
        if not token:
            return None
        try:
            return self._fernet.decrypt(token).decode()
        except InvalidToken:
            return None  # key was replaced; the user has to enter the secret again


def parse_env_lines(text: str) -> dict[str, str]:
    """NAME=value lines (as typed in Customize) → dict. Names must be environment-variable safe."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        if "=" not in line:
            continue
        name, value = line.split("=", 1)
        name = name.strip()
        if name and name.replace("_", "").isalnum() and not name[0].isdigit():
            out[name] = value.strip()
    return out
