"""bim-read: one entry point per source tool. Only Qlik Sense is wrapped so far."""

from __future__ import annotations

import io
import shutil
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

from . import qlik

#: ToolId → what can be read, and how to give it to BI Migrator.
READERS: dict[str, dict[str, str]] = {
    "ql": {"name": "Qlik Sense", "input": "the app’s .qvf file, or a .zip of a `qlik app unbuild` or `corectl unbuild` folder (or an ATA discovery folder)"},
}

MAX_ZIP_BYTES = 200 * 1024 * 1024
MAX_UNZIPPED_BYTES = 1024 * 1024 * 1024
MAX_FILES = 20_000


class ReadError(Exception):
    pass


def supported(tool: str | None) -> bool:
    return tool in READERS


def check_inside(path: str | Path, root: str | Path | None) -> Path:
    p = Path(path).expanduser().resolve()
    if root is not None:
        r = Path(root).expanduser().resolve()
        if p != r and r not in p.parents:
            raise ValueError(f"folder must be inside {r}")
    return p


def unpack_upload(data: bytes, dest: Path, name: str | None = None, tool: str = "ql") -> int:
    """An upload into dest (replacing what's there). As in ATA, only a .zip is unzipped; any other file the
    source takes (a .qvf, .twbx, .pbit, .json …, see uploads.UPLOADS) is kept as it is."""
    from . import uploads  # noqa: PLC0415  (uploads imports this module)

    low = (name or "").lower()
    if tool == "ql":
        if data[:4] == b"PK\x03\x04" or not low.endswith(".qvf"):
            return unpack_zip(data, dest)
    elif low.endswith(".zip") or not name:
        return unpack_zip(data, dest)
    elif tool in uploads.UPLOADS and not uploads.accepts(tool, low):
        raise ReadError(f"{name} isn’t a file this source takes. Upload {uploads.UPLOADS[tool]['hint']} "
                        f"({uploads.UPLOADS[tool]['accept']}).")
    if len(data) > MAX_ZIP_BYTES:
        raise ReadError(f"The file is larger than {MAX_ZIP_BYTES // 1024 // 1024} MB.")
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    (dest / (PurePosixPath(name.replace("\\", "/")).name or "app.qvf")).write_bytes(data)
    return 1


def unpack_zip(data: bytes, dest: Path) -> int:
    """Unzip an upload into dest (replacing what's there). Refuses unsafe or oversized archives."""
    if len(data) > MAX_ZIP_BYTES:
        raise ReadError(f"The file is larger than {MAX_ZIP_BYTES // 1024 // 1024} MB.")
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ReadError("That isn’t a .zip file.") from None
    infos = zf.infolist()
    if len(infos) > MAX_FILES:
        raise ReadError(f"The archive has more than {MAX_FILES:,} files.")
    total = 0
    for i in infos:
        name = PurePosixPath(i.filename.replace("\\", "/"))
        if name.is_absolute() or ".." in name.parts or (name.parts and ":" in name.parts[0]):
            raise ReadError(f"The archive has an unsafe path: {i.filename}")
        if (i.external_attr >> 16) & 0o170000 == 0o120000:
            raise ReadError(f"The archive contains a link: {i.filename}")
        total += i.file_size
        if total > MAX_UNZIPPED_BYTES:
            raise ReadError("The archive unpacks to more than 1 GB.")
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    root = dest.resolve()
    for i in infos:
        target = (dest / i.filename.replace("\\", "/")).resolve()
        if target != root and root not in target.parents:
            raise ReadError(f"The archive has an unsafe path: {i.filename}")
        if i.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(i) as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)
    return len(infos)


def analyse_input(tool: str, input_dir: Path, target: str, read_from: str) -> dict[str, Any]:
    if tool != "ql":
        raise ReadError(f"bim-read can’t read {tool} yet.")
    try:
        folder = qlik.find_export(input_dir)
        if not folder:
            # a .qvf (uploaded as it is, or inside the .zip): write it out as an unbuild folder first
            qvfs = qlik.find_qvfs(input_dir)
            if qvfs:
                folder = qlik.unbuild_qvf(qvfs[0])
        if not folder:
            raise ReadError("No Qlik app found. Upload the app’s .qvf file, or a .zip of a `qlik app unbuild` or `corectl unbuild` folder.")
        return qlik.analyse(qlik.extract(folder), target=target, read_from=read_from)
    except qlik.ReadError as e:
        raise ReadError(str(e)) from None
