"""Local drive mounting: mount remote shares as Windows drive letters.

- webdav / ftp / sftp: rclone mount (bundled rclone.exe) + WinFsp driver
- smb: native ``net use`` (no extra driver needed)

The bundled rclone.exe ships in ``vendor/rclone/`` (packaged next to the app).
WinFsp is detected and can be installed from the bundled MSI in ``vendor/winfsp/``.
"""
from __future__ import annotations

import ctypes
import json
import logging
import os
import re
import shutil
import string
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from app.backend import UserError
from app.utils import atomic_write_json, data_dir, resource_root
from app.winutil import CREATE_NO_WINDOW

LOG = logging.getLogger(__name__)

RCLONE_SUB = Path("vendor") / "rclone" / "rclone.exe"
WINFSP_MSI_SUB = Path("vendor") / "winfsp" / "winfsp-2.2.26323.msi"
WINFSP_DLL_CANDIDATES = [
    Path(os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)") / "WinFsp" / "bin" / "winfsp-x64.dll",
    Path(os.environ.get("ProgramFiles") or r"C:\Program Files") / "WinFsp" / "bin" / "winfsp-x64.dll",
]
WINFSP_DOWNLOAD_URL = "https://github.com/winfsp/winfsp/releases/download/v2.2/winfsp-2.2.26323.msi"

MOUNT_TYPES = ("webdav", "ftp", "sftp", "smb")
MOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
DRIVE_RE = re.compile(r"^[A-Za-z]$")
MAX_MOUNTS = 16


def _candidates() -> list[Path]:
    root = resource_root()
    out = [root / RCLONE_SUB, root.parent / RCLONE_SUB]
    exe = shutil.which("rclone")
    if exe:
        out.append(Path(exe))
    return out


def rclone_exe() -> Path | None:
    for p in _candidates():
        if p.is_file():
            return p
    return None


def winfsp_installed() -> bool:
    return any(p.is_file() for p in WINFSP_DLL_CANDIDATES)


def install_winfsp() -> tuple[bool, str]:
    """Install WinFsp from the bundled MSI (fallback: download from GitHub)."""
    root = resource_root()
    msi = None
    for cand in (root / WINFSP_MSI_SUB, root.parent / WINFSP_MSI_SUB):
        if cand.is_file():
            msi = cand
            break
    if msi is None:
        msi = root / WINFSP_MSI_SUB
    tmp = None
    if not msi.is_file():
        try:
            import urllib.request

            tmp = Path(os.environ.get("TEMP") or tempfile_dir()) / f"winfsp-{os.getpid()}.msi"
            LOG.info("downloading WinFsp from %s", WINFSP_DOWNLOAD_URL)
            urllib.request.urlretrieve(WINfsp_url(), tmp)
            msi = tmp
        except Exception as exc:
            return False, f"无法获取 WinFsp 安装包：{exc}"
    msiexec = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "msiexec.exe"
    try:
        proc = subprocess.run(
            [str(msiexec), "/i", str(msi), "/qn", "/norestart"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=600,
        )
    except subprocess.TimeoutExpired:
        return False, "WinFsp 安装超时（超过 10 分钟），请稍后在面板重试或手动运行安装包"
    except OSError as exc:
        return False, f"无法启动 WinFsp 安装程序：{exc}"
    finally:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
    if proc.returncode == 0 and winfsp_installed():
        return True, "WinFsp 已安装完成，现在可以把远程目录挂载为本地盘符了。"
    if proc.returncode in (3010, 1641):
        return True, "WinFsp 安装完成（可能需要重启后生效）。"
    out = ((proc.stdout or b"") + (proc.stderr or b"")).decode("mbcs", errors="replace").strip()
    return False, f"WinFsp 安装失败（退出码 {proc.returncode}）：{out[:300] or '未知错误'}"


def WINfsp_url() -> str:
    return WINFSP_DOWNLOAD_URL


def tempfile_dir() -> str:
    return os.environ.get("TEMP") or r"C:\Windows\Temp"


def used_drives() -> set[str]:
    bitmask = ctypes.windll.kernel32.GetLogicalDrives() if os.name == "nt" else 0
    out: set[str] = set()
    for i, letter in enumerate(string.ascii_uppercase):
        if bitmask & (1 << i):
            out.add(letter)
    return out


def free_drive(prefer: str = "") -> str:
    used = used_drives()
    if prefer and DRIVE_RE.match(prefer):
        letter = prefer.upper()
        if letter not in used:
            return letter
        raise UserError(f"盘符 {letter}: 已被占用，请换一个盘符", "drive_busy")
    for letter in "DEFGHIJKLMNOPQRSTUVWXYZ":
        if letter not in used:
            return letter
    raise UserError("没有空闲盘符可用了（D–Z 全部被占用）", "no_free_drive")


def mounts_path() -> Path:
    return data_dir() / "mounts.json"


def load_mounts() -> list[dict[str, Any]]:
    try:
        raw = json.loads(mounts_path().read_text(encoding="utf-8"))
    except Exception:
        return []
    return raw if isinstance(raw, list) else []


def save_mounts(items: list[dict[str, Any]]) -> None:
    atomic_write_json(mounts_path(), items)


def obscure_password(password: str) -> str:
    rclone = rclone_exe()
    if rclone is None:
        raise UserError("未找到内置 rclone.exe，请重新安装程序", "rclone_missing")
    proc = subprocess.run(
        [str(rclone), "obscure", password],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        creationflags=CREATE_NO_WINDOW,
        timeout=30,
    )
    out = proc.stdout.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0 or not out:
        raise UserError("密码处理失败", "obscure_failed")
    return out


def _parse_host_port(url: str, default: int) -> tuple[str, int]:
    m = re.match(r"^([\w.\-]+):(\d+)$", url.strip())
    if m:
        return m.group(1), int(m.group(2))
    return url.strip(), default


class MountManager:
    """Owns the mount list, rclone / net use processes and their state."""

    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = load_mounts()
        self.procs: dict[str, subprocess.Popen] = {}
        self.smb_drives: dict[str, str] = {}
        self.lock = threading.RLock()

    # ------------------------------------------------------------- meta / list

    def meta(self) -> dict[str, Any]:
        try:
            free = free_drive()
        except UserError:
            free = ""
        return {
            "rclone": rclone_exe() is not None,
            "winfsp": winfsp_installed(),
            "free_drive": free,
            "types": list(MOUNT_TYPES),
        }

    def list(self) -> list[dict[str, Any]]:
        out = []
        for m in self.items:
            out.append({**self._public(m), "mounted": self.is_mounted(m)})
        return out

    def _public(self, m: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": m["id"],
            "type": m["type"],
            "name": m.get("name") or "",
            "target": self._target(m),
            "user": m.get("user") or "",
            "drive": m.get("drive") or "",
            "enabled": bool(m.get("enabled", True)),
            "has_password": bool(m.get("password")),
        }

    def _target(self, m: dict[str, Any]) -> str:
        if m["type"] == "smb":
            return str(m.get("target") or "")
        return str(m.get("target") or "")

    # ------------------------------------------------------------- validation

    def _validate(self, payload: dict[str, Any], existing: dict[str, Any] | None = None) -> dict[str, Any]:
        mtype = str(payload.get("type") or (existing or {}).get("type") or "").strip().lower()
        if mtype not in MOUNT_TYPES:
            raise UserError("挂载类型只支持 webdav / ftp / sftp / smb", "bad_mount_type")

        target = str(payload.get("target", (existing or {}).get("target") or "")).strip()
        if not target:
            raise UserError("请填写挂载地址", "mount_target_empty")
        if mtype == "smb":
            if not re.match(r"^\\\\[\w.\- ]+\\[^\\/:*?\"<>|]{1,80}$", target):
                raise UserError("SMB 挂载地址格式应为 \\\\主机\\共享名，例如 \\\\192.168.1.5\\Media", "bad_smb_target")
        else:
            if not re.match(r"^[a-z][a-z0-9+.\-]*://", target, re.I):
                if mtype == "webdav":
                    target = "http://" + target
                elif mtype == "ftp":
                    target = "ftp://" + target
                elif mtype == "sftp":
                    target = "sftp://" + target
            if mtype == "webdav" and not re.match(r"^https?://", target, re.I):
                raise UserError("WebDAV 挂载地址必须是 http:// 或 https:// 开头", "bad_webdav_target")
            if len(target) > 500:
                raise UserError("挂载地址过长", "bad_mount_target")

        user = str(payload.get("user", (existing or {}).get("user") or "")).strip()
        if mtype == "smb" and user and "\\" not in user and user not in ("guest",):
            user = user  # allow bare usernames; Windows resolves them
        password = payload.get("password", None)
        if password is None:
            password = (existing or {}).get("password") or ""
        password = str(password)
        if any(ord(c) < 32 or ord(c) == 127 for c in password):
            raise UserError("密码不能包含换行或控制字符", "bad_mount_password")

        drive = str(payload.get("drive", (existing or {}).get("drive") or "")).strip().rstrip(":").upper()
        if not DRIVE_RE.match(drive or ""):
            drive = free_drive()
        else:
            used = used_drives()
            same = bool(existing) and existing.get("drive", "").upper() == drive
            if not same and drive in used:
                raise UserError(f"盘符 {drive}: 已被占用，请换一个盘符", "drive_busy")
            if not same and any(
                m is not existing and (m.get("drive") or "").upper() == drive for m in self.items
            ):
                raise UserError(f"盘符 {drive}: 已被其他挂载配置使用，请换一个盘符", "drive_taken")

        name = str(payload.get("name", (existing or {}).get("name") or "")).strip()
        if len(name) > 60:
            raise UserError("挂载名称过长（最多 60 个字符）", "bad_mount_name")

        enabled = payload.get("enabled", (existing or {}).get("enabled", True))
        return {
            "type": mtype,
            "target": target,
            "user": user,
            "password": password,
            "drive": drive,
            "name": name or f"{mtype.upper()} {drive}:",
            "enabled": bool(enabled),
        }

    # ---------------------------------------------------------------- actions

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if len(self.items) >= MAX_MOUNTS:
                raise UserError(f"最多只能创建 {MAX_MOUNTS} 个挂载", "too_many_mounts")
            import secrets

            mid = "m" + secrets.token_hex(4)
            while any(m["id"] == mid for m in self.items):
                mid = "m" + secrets.token_hex(4)
            item = self._validate(payload)
            item["id"] = mid
            self.items.append(item)
            mounted = False
            if item["enabled"]:
                try:
                    self._mount(item)
                    mounted = True
                except Exception:
                    # 挂载失败时回滚，避免留下“已保存但未挂载”的半成品配置
                    self.items.remove(item)
                    self._persist()
                    raise
            self._persist()
            return {"ok": True, "id": mid, "mounted": mounted, "mounts": self.list(), "meta": self.meta()}

    def update(self, mid: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            item = self._find(mid)
            # 先校验新配置，校验失败时保持原有挂载不动
            merged = self._validate(payload, existing=item)
            merged["id"] = item["id"]
            was_enabled = self.is_mounted(item)
            if was_enabled:
                self._unmount(item)
            self.items[self.items.index(item)] = merged
            if merged["enabled"]:
                try:
                    self._mount(merged)
                except Exception:
                    # 新配置挂载失败：回滚为旧配置，并尽量恢复旧挂载
                    self.items[self.items.index(merged)] = item
                    self._persist()
                    if was_enabled:
                        try:
                            self._mount(item)
                        except Exception:
                            LOG.exception("failed to restore previous mount %s", mid)
                    raise
            self._persist()
            return {"ok": True, "mounts": self.list(), "meta": self.meta()}

    def remove(self, mid: str) -> dict[str, Any]:
        with self.lock:
            item = self._find(mid)
            if self.is_mounted(item):
                self._unmount(item)
            self.items.remove(item)
            self._persist()
            return {"ok": True, "mounts": self.list(), "meta": self.meta()}

    def set_enabled(self, mid: str, enabled: bool) -> dict[str, Any]:
        with self.lock:
            item = self._find(mid)
            if enabled:
                if not self.is_mounted(item):
                    self._mount(item)
            else:
                if self.is_mounted(item):
                    self._unmount(item)
            item["enabled"] = bool(enabled)
            self._persist()
            return {"ok": True, "mounts": self.list(), "meta": self.meta()}

    def _find(self, mid: str) -> dict[str, Any]:
        for m in self.items:
            if m["id"] == mid:
                return m
        raise UserError(f"找不到挂载配置：{mid}", "mount_missing")

    def _persist(self) -> None:
        try:
            save_mounts(self.items)
        except Exception:
            LOG.exception("failed to persist mounts.json")

    # ----------------------------------------------------------------- mount

    def is_mounted(self, m: dict[str, Any]) -> bool:
        drive = (m.get("drive") or "").upper()
        if not drive:
            return False
        if m["type"] == "smb":
            return f"{drive}:" in self._net_use_drives()
        proc = self.procs.get(m["id"])
        return proc is not None and proc.poll() is None and os.path.exists(f"{drive}:\\")

    def _net_use_drives(self) -> list[str]:
        try:
            proc = subprocess.run(
                ["net", "use"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                timeout=15,
            )
            out = proc.stdout.decode("mbcs", errors="replace")
            return re.findall(r"([A-Z]):\s", out)
        except Exception:
            return []

    def _mount(self, m: dict[str, Any]) -> None:
        drive = (m.get("drive") or "").upper()
        drive_path = f"{drive}:\\"
        if os.path.exists(drive_path):
            raise UserError(f"盘符 {drive}: 已被占用，请换一个盘符后再挂载", "drive_busy")
        if m["type"] == "smb":
            self._mount_smb(m)
            return
        if rclone_exe() is None:
            raise UserError("未找到内置 rclone.exe，请重新安装程序", "rclone_missing")
        if not winfsp_installed():
            raise UserError(
                "挂载需要 WinFsp 驱动（仅首次需要）。请在「挂载」设置中点击「安装 WinFsp」，安装后重试。",
                "winfsp_missing",
            )
        args = [str(rclone_exe()), "mount", f":{m['type']}:", f"{drive}:", "--volname", m.get("name") or "CopyParty Mount"]
        user = m.get("user") or ""
        password = m.get("password") or ""
        if m["type"] == "webdav":
            args += ["--webdav-url", m["target"]]
            if user:
                args += ["--webdav-user", user]
            if password:
                args += ["--webdav-pass", obscure_password(password)]
        elif m["type"] == "ftp":
            host, port = _parse_host_port(re.sub(r"^ftp://", "", m["target"], flags=re.I).rstrip("/"), 21)
            args += ["--ftp-host", host, "--ftp-port", str(port)]
            if user:
                args += ["--ftp-user", user]
            if password:
                args += ["--ftp-pass", obscure_password(password)]
        elif m["type"] == "sftp":
            host, port = _parse_host_port(re.sub(r"^sftp://", "", m["target"], flags=re.I).rstrip("/"), 22)
            args += ["--sftp-host", host, "--sftp-port", str(port)]
            if user:
                args += ["--sftp-user", user]
            if password:
                args += ["--sftp-pass", obscure_password(password)]
        args += ["--vfs-cache-mode", "writes", "--dir-cache-time", "10s"]
        # 日志写入文件而不是管道：避免长时间运行后 stderr 管道写满阻塞 rclone
        log_path = data_dir() / "logs" / f"mount-{m['id']}.log"
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        args += ["--log-file", str(log_path), "--log-level", "INFO"]

        def _log_tail(limit: int = 400) -> str:
            try:
                text = log_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                return ""
            lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
            return " | ".join(lines[-3:])[-limit:]

        try:
            proc = subprocess.Popen(
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW,
            )
        except OSError as exc:
            raise UserError(f"rclone 启动失败：{exc}", "mount_start_failed") from None
        # rclone mount returns quickly once the drive letter is up; give it a moment
        deadline = time.time() + 12
        while time.time() < deadline:
            if proc.poll() is not None:
                err = _log_tail()
                raise UserError(f"挂载失败：{err or 'rclone 已退出'}", "mount_failed")
            if os.path.exists(drive_path):
                with self.lock:
                    self.procs[m["id"]] = proc
                LOG.info("mounted %s %s -> %s:", m["type"], m["target"], drive)
                return
            time.sleep(0.4)
        try:
            proc.kill()
        except Exception:
            pass
        err = _log_tail()
        raise UserError(
            "挂载超时：盘符未能就绪，请检查地址与账号密码" + (f"（{err}）" if err else ""),
            "mount_timeout",
        )

    def _mount_smb(self, m: dict[str, Any]) -> None:
        drive = (m.get("drive") or "").upper()
        cmd = ["net", "use", f"{drive}:", m["target"], "/persistent:no", "/y"]
        if m.get("user"):
            cmd += [f"/user:{m['user']}"]
            # 无密码时显式传空串，避免 net use 在无交互环境下等待输入密码
            cmd += [m.get("password") or ""]
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=30
        )
        out = ((proc.stdout or b"") + (proc.stderr or b"")).decode("mbcs", errors="replace").strip()
        if proc.returncode != 0:
            raise UserError(f"SMB 挂载失败：{out[:300] or 'net use 返回错误'}", "smb_mount_failed")
        self.smb_drives[m["id"]] = f"{drive}:"
        LOG.info("smb mounted %s -> %s:", m["target"], drive)

    def _unmount(self, m: dict[str, Any]) -> None:
        drive = (m.get("drive") or "").upper()
        if m["type"] == "smb":
            # 只断开确实存在的映射，避免误删用户自己的同名盘符映射
            if f"{drive}:" in self._net_use_drives():
                try:
                    subprocess.run(
                        ["net", "use", f"{drive}:", "/delete", "/y"],
                        stdin=subprocess.DEVNULL,
                        capture_output=True,
                        creationflags=CREATE_NO_WINDOW,
                        timeout=30,
                    )
                except Exception:
                    LOG.exception("net use delete %s: failed", drive)
            self.smb_drives.pop(m["id"], None)
            return
        proc = self.procs.pop(m["id"], None)
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except Exception:
                proc.kill()
        # drive letter can linger a moment after rclone exits
        deadline = time.time() + 6
        while time.time() < deadline and os.path.exists(f"{drive}:\\"):
            time.sleep(0.3)

    def unmount_all(self) -> None:
        with self.lock:
            for m in list(self.items):
                try:
                    if self.is_mounted(m):
                        self._unmount(m)
                except Exception:
                    LOG.exception("unmount %s failed", m.get("id"))

    def mount_all_enabled(self) -> None:
        """Auto-mount enabled mounts at startup (best effort, in background)."""
        with self.lock:
            items = [m for m in self.items if m.get("enabled")]
        for m in items:
            try:
                if not self.is_mounted(m):
                    with self.lock:
                        self._mount(m)
            except UserError as exc:
                LOG.warning("auto-mount %s failed: %s", m.get("id"), exc.message)
            except Exception:
                LOG.exception("auto-mount %s failed", m.get("id"))
