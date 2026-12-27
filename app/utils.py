"""Shared paths, small helpers and logging configuration."""
from __future__ import annotations

import json
import logging
import logging.handlers
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

from app import APP_ID

PANEL_PORT_RANGE = range(39230, 39241)
DEFAULT_OVERLAY_HINT = (
    "未检测到组网网卡。请先安装并登录 Tailscale、ZeroTier、Radmin VPN、蒲公英等组网工具，"
    "让本机加入虚拟局域网后，再点击“重新扫描”。"
)

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def strip_ansi(text: str) -> str:
    text = _ANSI_RE.sub("", text)
    return _CTRL_RE.sub("", text)


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def resource_root() -> Path:
    """Directory holding bundled read-only resources (web/, assets/)."""
    if is_frozen():
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parent.parent


def install_root() -> Path:
    """Directory where the application executables live."""
    if is_frozen():
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def data_dir() -> Path:
    override = os.environ.get("CPP_PANEL_DATA")
    if override:
        p = Path(override).expanduser().resolve()
    else:
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        p = Path(base) / APP_ID
    p.mkdir(parents=True, exist_ok=True)
    return p


def config_path() -> Path:
    return data_dir() / "config.json"


def runtime_path() -> Path:
    return data_dir() / "runtime.json"


def log_path() -> Path:
    return data_dir() / "logs" / "copyparty.log"


def panel_log_path() -> Path:
    return data_dir() / "logs" / "panel.log"


def hist_dir() -> Path:
    return data_dir() / "hist"


def cert_dir() -> Path:
    return data_dir() / "certs"


def copyparty_exe() -> Path | None:
    override = os.environ.get("COPYPARTY_EXE")
    candidates: list[Path] = []
    if override:
        candidates.append(Path(override))
    candidates.append(install_root() / "copyparty.exe")
    if not is_frozen():
        candidates.append(resource_root() / "vendor" / "copyparty.exe")
    for c in candidates:
        if c.is_file():
            return c
    return None


def atomic_write_json(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path: Path, default: Any = None) -> Any:
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def setup_logging(rotate: bool = True) -> None:
    try:
        logfile = panel_log_path()
        logfile.parent.mkdir(parents=True, exist_ok=True)
        if rotate:
            handler: logging.Handler = logging.handlers.RotatingFileHandler(
                logfile, maxBytes=1_000_000, backupCount=2, encoding="utf-8"
            )
        else:
            # 辅助子进程（如内嵌面板窗口）只追加日志，不与主进程争抢日志轮转
            handler = logging.FileHandler(logfile, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s"))
        root = logging.getLogger()
        root.setLevel(logging.INFO)
        root.addHandler(handler)
    except Exception:
        pass


def tail_file(path: Path, max_lines: int = 200, max_bytes: int = 512 * 1024) -> list[str]:
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > max_bytes:
                fh.seek(-max_bytes, os.SEEK_END)
            raw = fh.read()
        lines = raw.decode("utf-8", errors="replace").splitlines()
        return [strip_ansi(x) for x in lines[-max_lines:]]
    except Exception:
        return []
