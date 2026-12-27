"""Configuration, copyparty process supervision and panel status logic."""
from __future__ import annotations

import copy
import ipaddress
import logging
import os
import re
import secrets
import socket
import subprocess
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable

from app import APP_NAME, APP_VERSION, UPSTREAM_VERSION
from app.certs import ensure_cert
from app.network import BindError, get_network, resolve_binds
from app.utils import (
    DEFAULT_OVERLAY_HINT,
    PANEL_PORT_RANGE,
    atomic_write_json,
    cert_dir,
    config_path,
    copyparty_exe,
    data_dir,
    hist_dir,
    install_root,
    log_path,
    read_json,
    strip_ansi,
    tail_file,
)
from app.winutil import (
    CREATE_NO_WINDOW,
    SMB_FIREWALL_RULE,
    SMB_PORT,
    SMB_SHARE_NAME,
    JobGuard,
    apply_smb_shares,
    app_exe,
    copy_text,
    ensure_smb_firewall,
    get_autostart,
    is_admin,
    kill_process_tree,
    open_folder,
    open_url,
    pick_folder,
    remove_smb_share,
    repair_firewall,
    set_autostart,
    smb_anonymous_marker_exists,
)

LOG = logging.getLogger(__name__)

FTP_RANGE = "12000-12099"
FTP_PASSIVE_START = 12000
FTP_PASSIVE_END = 12099
FTP_USERNAME = "share"
FTP_CUSTOM_USER_RE = re.compile(r"^[A-Za-z0-9._@-]{1,64}$")
FIREWALL_RULE = "CopyParty Panel (copyparty.exe)"

PROTOCOL_KEYS = ("http", "https", "webdav", "ftp", "tftp", "smb")
PERM_ORDER = ("r", "w", "m", "d", "a", ".")

PERMISSION_META = [
    {"key": "r", "label": "浏览与下载", "hint": "查看目录、预览与下载文件"},
    {"key": "w", "label": "上传文件", "hint": "向共享目录上传新文件"},
    {"key": "m", "label": "移动文件", "hint": "移动或重命名文件"},
    {"key": "d", "label": "删除文件", "hint": "删除文件（也是覆盖写入的前提）"},
    {"key": "a", "label": "管理面板", "hint": "查看上传者信息与 copyparty 控制台"},
    {"key": ".", "label": "查看隐藏文件", "hint": "允许浏览以点开头的文件"},
]

PERM_PRESETS = [
    {"id": "read", "name": "只读浏览", "desc": "可以查看目录、在线预览与下载文件", "perms": ["r"]},
    {"id": "upload", "name": "仅上传", "desc": "投递箱模式：只能上传，不能浏览或下载", "perms": ["w"]},
    {"id": "readwrite", "name": "上传下载", "desc": "可以浏览、下载和上传，但不能删除或移动", "perms": ["r", "w"]},
    {"id": "modify", "name": "读写管理", "desc": "可上传、覆盖、移动、删除文件，适合团队协作", "perms": ["r", "w", "m", "d"]},
    {"id": "full", "name": "完全管理", "desc": "全部文件操作，外加 copyparty 管理权限", "perms": ["r", "w", "m", "d", "a", "."]},
]

CONFIG_VERSION = 2
MAX_SHARES = 32
SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
SMB_NAME_BAD_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')

DEFAULT_CONFIG: dict[str, Any] = {
    "version": CONFIG_VERSION,
    "mode": "lan",
    "bind_ip": "",
    "bind_ip_overlay": "",
    "protocols": {"http": True, "https": True, "webdav": True, "ftp": False, "tftp": False, "smb": False},
    "ports": {"web": 3923, "ftp": 3921, "tftp": 3969},
    "password": "",
    "ftp_user": "",
    "ftp_password": "",
    "mcp": {"enabled": True, "allow_lan": True, "allow_overlay": True},
    "shares": [],
    "share_enabled": True,
}


class UserError(Exception):
    """A validation or user-facing error surfaced to the management UI."""

    def __init__(self, message: str, code: str = "invalid") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def default_share_folder() -> Path:
    return Path.home() / "CopyPartyShare"


def ensure_default_folder() -> str:
    folder = default_share_folder()
    try:
        folder.mkdir(parents=True, exist_ok=True)
        readme = folder / "欢迎使用 CopyParty.txt"
        if not readme.exists():
            readme.write_text(
                "这个文件夹是 CopyParty 面板的默认共享目录。\r\n"
                "你可以在管理面板里把共享目录改成任何其他文件夹，或直接删除这个文件。\r\n",
                encoding="utf-8",
            )
    except Exception:
        LOG.exception("failed to create default share folder")
    return str(folder)


def canonical_perms(perms: list[str] | tuple[str, ...]) -> list[str]:
    selected = {p for p in perms if p in PERM_ORDER}
    if ("a" in selected or "." in selected) and "r" not in selected:
        selected.add("r")
    return [p for p in PERM_ORDER if p in selected]


def perm_string(perms: list[str]) -> str:
    return "".join(canonical_perms(perms))


def describe_perms(perms: list[str]) -> str:
    cp = set(canonical_perms(perms))
    if cp == {"w"}:
        return "仅上传（投递箱，不能浏览或下载）"
    parts: list[str] = []
    if "r" in cp:
        parts.append("浏览与下载")
    if "w" in cp:
        parts.append("上传")
    if "m" in cp:
        parts.append("移动")
    if "d" in cp:
        parts.append("删除")
    if "a" in cp:
        parts.append("管理面板")
    if "." in cp:
        parts.append("查看隐藏文件")
    return "、".join(parts) if parts else "无权限"


def permission_summary(cfg: dict[str, Any]) -> str:
    shares = cfg.get("shares") or []
    if not shares:
        return "未添加共享文件夹"
    if len(shares) == 1:
        return describe_perms(shares[0]["permissions"])
    return f"共 {len(shares)} 个共享文件夹"


def smb_write_allowed(perms: list[str] | tuple[str, ...]) -> bool:
    """SMB is mapped to a share-level read or change grant (no per-user copyparty rules)."""
    cp = set(canonical_perms(list(perms)))
    return bool(cp & {"w", "m", "d"})


WEB_FAMILY = ("http", "https", "webdav", "ftp", "tftp")


def new_share_id(taken: set[str] | None = None) -> str:
    taken = taken or set()
    while True:
        sid = "s" + secrets.token_hex(4)
        if sid not in taken:
            return sid


def is_drive_root(folder: str) -> bool:
    """True for a whole-disk path such as 'D:\\' or 'D:/'."""
    if not isinstance(folder, str):
        return False
    p = folder.strip()
    return len(p) == 3 and p[0].isalpha() and p[1] == ":" and p[2] in ("\\", "/")


def copyparty_volume_src(folder: str) -> str:
    """copyparty wants a drive root written as 'D:/' (a bare 'D:' is drive-relative)."""
    if is_drive_root(folder):
        return folder[0] + ":/"
    return folder


def normalize_folder_input(folder: str) -> str:
    """Expand and normalize a user-supplied folder path, keeping drive roots as 'D:\\'."""
    p = os.path.expandvars(os.path.expanduser(folder.strip()))
    if len(p) >= 2 and p[0] == p[-1] and p[0] in ('"', "'"):
        p = p[1:-1].strip()
    if any(ord(c) < 32 for c in p):
        raise UserError("文件夹路径包含非法字符", "folder_invalid")
    if len(p) == 2 and p[0].isalpha() and p[1] == ":":
        p = p + "\\"
    if is_drive_root(p):
        return p[0].upper() + ":\\"
    return os.path.normpath(os.path.abspath(p))


def share_label(folder: str) -> str:
    """Short human-readable label for a folder (drive roots show as 'D 盘')."""
    if is_drive_root(folder):
        return f"{folder[0].upper()} 盘"
    name = os.path.basename(os.path.normpath(folder)) if folder else ""
    return name or folder


def _name_component(text: str, limit: int = 40) -> str:
    comp = re.sub(r"[^\w.-]+", "-", text or "", flags=re.UNICODE).strip("-._")
    if len(comp) > limit:
        comp = comp[:limit].rstrip("-._")
    return comp


def auto_smb_name(folder: str, taken: set[str]) -> str:
    """Generate a unique Windows share name from a folder path.

    Drive roots use the drive letter (CopyParty-D), other folders use their
    folder name (CopyParty-<name>); collisions get a -2/-3 suffix.
    """
    if is_drive_root(folder):
        base = folder[0]
    else:
        base = os.path.basename(os.path.normpath(folder)) if folder else ""
    comp = _name_component(base)
    stem = (f"{SMB_SHARE_NAME}-{comp}" if comp else SMB_SHARE_NAME)[:80]
    name = stem
    n = 2
    while name.lower() in taken:
        suffix = f"-{n}"
        name = stem[: 80 - len(suffix)] + suffix
        n += 1
    return name


def volume_mount_name(folder: str, taken: set[str]) -> str:
    """Unique URL folder name for multi-folder copyparty volumes."""
    if is_drive_root(folder):
        base = folder[0]
    else:
        base = os.path.basename(os.path.normpath(folder)) if folder else ""
    comp = _name_component(base) or "share"
    name = comp
    n = 2
    while name.lower() in taken:
        name = f"{comp}-{n}"
        n += 1
    taken.add(name.lower())
    return name


def share_uses_web(cfg: dict[str, Any], sh: dict[str, Any]) -> bool:
    """Whether the folder is served by the copyparty kernel (web/WebDAV/FTP/TFTP)."""
    prot = cfg["protocols"]
    return bool(sh.get("web", True)) and any(prot.get(k) for k in WEB_FAMILY)


def share_uses_smb(cfg: dict[str, Any], sh: dict[str, Any]) -> bool:
    return bool(sh.get("smb", True)) and bool(cfg["protocols"].get("smb"))


def web_mounts_for(cfg: dict[str, Any]) -> list[tuple[dict[str, Any], str]]:
    """(share, url_path) for every enabled web share.

    A single web folder is mounted at the URL root (path ''), exactly like the
    old single-folder mode. Two or more folders get unique mount names, because
    copyparty cannot mount two volumes at the same path (or with the same
    basename) and refuses to start.
    """
    shares = [sh for sh in cfg.get("shares", []) if sh.get("enabled") and share_uses_web(cfg, sh)]
    if not shares:
        return []
    if len(shares) == 1:
        return [(shares[0], "")]
    taken: set[str] = set()
    return [(sh, volume_mount_name(sh["folder"], taken)) for sh in shares]


def _legacy_share(folder: str, permissions: Any, smb_anonymous: Any, sid: str = "slegacy01") -> dict[str, Any]:
    return {
        "id": sid,
        "folder": folder,
        "enabled": True,
        "permissions": permissions,
        "web": True,
        "smb": True,
        "smb_name": SMB_SHARE_NAME,
        "smb_anonymous": smb_anonymous,
    }


def _share_default(folder: str) -> dict[str, Any]:
    return {
        "id": new_share_id(),
        "folder": folder,
        "enabled": True,
        "permissions": ["r", "w"],
        "web": True,
        "smb": True,
        "smb_name": auto_smb_name(folder, set()),
        "smb_anonymous": False,
    }


def _blank_config() -> dict[str, Any]:
    return copy.deepcopy(DEFAULT_CONFIG)


def _coerce_saved(raw: Any) -> dict[str, Any]:
    """Leniently merge a persisted config (v1 single-folder or v2 multi-folder) with defaults."""
    cfg = _blank_config()
    if not isinstance(raw, dict):
        return cfg
    if raw.get("mode") in ("lan", "overlay", "both"):
        cfg["mode"] = raw["mode"]
    if isinstance(raw.get("bind_ip"), str):
        cfg["bind_ip"] = raw["bind_ip"].strip()
    if isinstance(raw.get("bind_ip_overlay"), str):
        cfg["bind_ip_overlay"] = raw["bind_ip_overlay"].strip()
    prot = raw.get("protocols")
    if isinstance(prot, dict):
        for k in PROTOCOL_KEYS:
            if isinstance(prot.get(k), bool):
                cfg["protocols"][k] = prot[k]
    ports = raw.get("ports")
    if isinstance(ports, dict):
        for k in ("web", "ftp", "tftp"):
            try:
                v = int(ports.get(k))
                if 1 <= v <= 65535:
                    cfg["ports"][k] = v
            except (TypeError, ValueError):
                pass
    if isinstance(raw.get("password"), str):
        cfg["password"] = raw["password"]
    fu = raw.get("ftp_user")
    if isinstance(fu, str) and FTP_CUSTOM_USER_RE.match(fu.strip()) and fu.strip().lower() not in (FTP_USERNAME, "anonymous"):
        cfg["ftp_user"] = fu.strip()
        fp = raw.get("ftp_password")
        if isinstance(fp, str) and fp and all(ord(c) >= 32 and ord(c) != 127 for c in fp) and len(fp) <= 128:
            cfg["ftp_password"] = fp
    if isinstance(raw.get("share_enabled"), bool):
        cfg["share_enabled"] = raw["share_enabled"]
    mcp_raw = raw.get("mcp")
    if isinstance(mcp_raw, dict):
        for _k in ("enabled", "allow_lan", "allow_overlay"):
            if isinstance(mcp_raw.get(_k), bool):
                cfg["mcp"][_k] = mcp_raw[_k]

    used_ids: set[str] = set()
    used_names: set[str] = set()
    used_folders: set[str] = set()

    def coerce_share(item: Any, legacy: bool = False) -> dict[str, Any] | None:
        if not isinstance(item, dict):
            return None
        folder = item.get("folder")
        if not isinstance(folder, str) or not folder.strip():
            return None
        folder = folder.strip()
        fkey = os.path.normcase(folder)
        if fkey in used_folders:
            return None
        used_folders.add(fkey)
        perms_raw = item.get("permissions")
        perms = canonical_perms([str(x) for x in perms_raw]) if isinstance(perms_raw, list) else []
        if not perms or ("r" not in perms and "w" not in perms):
            perms = ["r", "w"]
        sid = item.get("id")
        if not isinstance(sid, str) or not SHARE_ID_RE.match(sid) or sid in used_ids:
            sid = new_share_id(used_ids)
        used_ids.add(sid)
        name = item.get("smb_name")
        name = name.strip() if isinstance(name, str) else ""
        if name and (
            len(name) > 80
            or SMB_NAME_BAD_RE.search(name)
            or name in (".", "..")
            or name.endswith(".")
            or name.lower() in used_names
        ):
            name = ""
        if not name:
            name = auto_smb_name(folder, used_names)
        used_names.add(name.lower())
        anon = item.get("smb_anonymous")
        return {
            "id": sid,
            "folder": folder,
            "enabled": item.get("enabled") is not False,
            "permissions": perms,
            "web": item.get("web") is not False,
            "smb": item.get("smb") is not False,
            "smb_name": name,
            "smb_anonymous": bool(anon) if isinstance(anon, bool) else False,
        }

    shares: list[dict[str, Any]] = []
    raw_shares = raw.get("shares")
    if isinstance(raw_shares, list):
        for item in raw_shares[:MAX_SHARES]:
            sh = coerce_share(item)
            if sh:
                shares.append(sh)
    if not shares and isinstance(raw.get("folder"), str) and raw["folder"].strip():
        # migrate the single-folder config (v1) into a one-entry share list
        sh = coerce_share(
            _legacy_share(raw["folder"].strip(), raw.get("permissions"), raw.get("smb_anonymous", False))
        )
        if sh:
            shares.append(sh)
    if cfg["ftp_user"] and not cfg["ftp_password"]:
        cfg["ftp_user"] = ""
    cfg["shares"] = shares
    return cfg


def validate_config(raw: Any, net: dict[str, Any] | None = None, manager_port: int | None = None) -> dict[str, Any]:
    """Strictly validate a config from the UI and return a normalized copy.

    Raises UserError with a user-friendly Chinese message.
    """
    if not isinstance(raw, dict):
        raise UserError("配置数据格式不正确", "bad_config")
    cfg = _blank_config()

    mode = raw.get("mode")
    if mode not in ("lan", "overlay", "both"):
        raise UserError("共享范围只能是局域网共享、组网共享，或两者同时开启", "bad_mode")
    cfg["mode"] = mode

    bind_ip = raw.get("bind_ip", "")
    if bind_ip is None:
        bind_ip = ""
    if not isinstance(bind_ip, str):
        raise UserError("网卡选择数据格式不正确", "bad_bind")
    bind_ip = bind_ip.strip()
    if bind_ip:
        try:
            bind_ip = str(ipaddress.IPv4Address(bind_ip))
        except ValueError:
            raise UserError("网卡 IP 地址格式不正确", "bad_bind")
    cfg["bind_ip"] = bind_ip

    bind_overlay = raw.get("bind_ip_overlay", "")
    if bind_overlay is None:
        bind_overlay = ""
    if not isinstance(bind_overlay, str):
        raise UserError("网卡选择数据格式不正确", "bad_bind")
    bind_overlay = bind_overlay.strip()
    if bind_overlay:
        try:
            bind_overlay = str(ipaddress.IPv4Address(bind_overlay))
        except ValueError:
            raise UserError("网卡 IP 地址格式不正确", "bad_bind")
    # bind_ip_overlay 只在“局域网 + 组网”同时开启时有意义
    cfg["bind_ip_overlay"] = bind_overlay if mode == "both" else ""
    if net is not None:
        try:
            resolve_binds(mode, bind_ip, cfg["bind_ip_overlay"], net)
        except BindError as exc:
            raise UserError(exc.message, exc.code) from None

    prot_raw = raw.get("protocols")
    if not isinstance(prot_raw, dict):
        raise UserError("协议配置格式不正确", "bad_protocols")
    for k in PROTOCOL_KEYS:
        v = prot_raw.get(k, False)
        if not isinstance(v, bool):
            raise UserError("协议开关必须是布尔值", "bad_protocols")
        cfg["protocols"][k] = v
    prot = cfg["protocols"]
    if not any(prot.values()):
        raise UserError("请至少启用一种共享协议", "no_protocols")
    if prot["webdav"] and not (prot["http"] or prot["https"]):
        raise UserError("启用 WebDAV 时，需要同时启用 HTTP 或 HTTPS", "webdav_needs_web")

    ports_raw = raw.get("ports")
    if not isinstance(ports_raw, dict):
        raise UserError("端口配置格式不正确", "bad_ports")
    for k, label in (("web", "网页/WebDAV 端口"), ("ftp", "FTP 端口"), ("tftp", "TFTP 端口")):
        v = ports_raw.get(k)
        if isinstance(v, bool):
            raise UserError(f"{label}格式不正确", "bad_ports")
        try:
            p = int(str(v).strip())
        except (TypeError, ValueError):
            raise UserError(f"{label}必须是数字", "bad_ports")
        if not (1024 <= p <= 65535):
            raise UserError(f"{label}必须在 1024–65535 之间", "bad_port_range")
        cfg["ports"][k] = p

    web_active = prot["http"] or prot["https"] or prot["webdav"]
    active: list[tuple[str, int]] = []
    if web_active:
        active.append(("网页 / WebDAV", cfg["ports"]["web"]))
    if prot["ftp"]:
        active.append(("FTP", cfg["ports"]["ftp"]))
    if prot["tftp"]:
        active.append(("TFTP", cfg["ports"]["tftp"]))
    if prot["smb"]:
        for label, p in active:
            if p == SMB_PORT:
                raise UserError(
                    f"SMB 固定使用 TCP {SMB_PORT} 端口，{label}端口不能也设为 {SMB_PORT}，请改用其他端口",
                    "smb_port_conflict",
                )
    seen: dict[int, str] = {}
    for label, p in active:
        if p in seen:
            raise UserError(f"{label}与{seen[p]}的端口号不能相同（{p}）", "port_duplicate")
        seen[p] = label
    if prot["ftp"] or prot["tftp"]:
        for label, p in active:
            if FTP_PASSIVE_START <= p <= FTP_PASSIVE_END:
                raise UserError(
                    f"{label}端口 {p} 与 FTP/TFTP 被动端口范围 {FTP_RANGE} 冲突，请换一个端口（例如默认的 3923 / 3921 / 3969）",
                    "port_passive_conflict",
                )
    reserved = set(PANEL_PORT_RANGE)
    if manager_port:
        reserved.add(manager_port)
    for label, p in active:
        if p in reserved:
            raise UserError(f"{label}端口 {p} 与管理面板端口冲突，请换一个端口", "port_panel_conflict")

    password = raw.get("password", "")
    if password is None:
        password = ""
    if not isinstance(password, str):
        raise UserError("访问密码格式不正确", "bad_password")
    password = password.strip()
    if password:
        if any(ord(c) < 32 or ord(c) == 127 for c in password):
            raise UserError("访问密码不能包含换行或控制字符", "bad_password")
        if len(password) > 128:
            raise UserError("访问密码过长（最多 128 个字符）", "bad_password")
        if len(password) < 4:
            raise UserError("访问密码至少需要 4 个字符", "password_short")
    cfg["password"] = password

    # ---- FTP-only account (configured in the panel; does not need a Windows user)
    ftp_user = raw.get("ftp_user", "")
    if ftp_user is None:
        ftp_user = ""
    if not isinstance(ftp_user, str):
        raise UserError("FTP 用户名格式不正确", "bad_ftp_user")
    ftp_user = ftp_user.strip()
    if ftp_user:
        if not FTP_CUSTOM_USER_RE.match(ftp_user):
            raise UserError("FTP 用户名只能包含字母、数字、点、下划线、@ 和连字符，且不超过 64 个字符", "bad_ftp_user")
        if ftp_user.lower() in (FTP_USERNAME, "anonymous"):
            raise UserError(f"FTP 用户名不能使用保留名称 {FTP_USERNAME} 或 anonymous，请换一个", "bad_ftp_user")
    ftp_password = raw.get("ftp_password", "")
    if ftp_password is None:
        ftp_password = ""
    if not isinstance(ftp_password, str):
        raise UserError("FTP 密码格式不正确", "bad_ftp_password")
    ftp_password = ftp_password.strip()
    if ftp_user:
        if not ftp_password:
            raise UserError("启用 FTP 独立账号时，请填写 FTP 密码（或点击「随机生成」）", "ftp_password_empty")
        if any(ord(c) < 32 or ord(c) == 127 for c in ftp_password):
            raise UserError("FTP 密码不能包含换行或控制字符", "bad_ftp_password")
        if len(ftp_password) < 4:
            raise UserError("FTP 密码至少需要 4 个字符", "ftp_password_short")
        if len(ftp_password) > 128:
            raise UserError("FTP 密码过长（最多 128 个字符）", "bad_ftp_password")
    else:
        ftp_password = ""
    cfg["ftp_user"] = ftp_user
    cfg["ftp_password"] = ftp_password

    # ---- MCP (agent remote control)
    mcp_raw = raw.get("mcp")
    mcp = copy.deepcopy(cfg["mcp"])
    if isinstance(mcp_raw, dict):
        for key in ("enabled", "allow_lan", "allow_overlay"):
            if isinstance(mcp_raw.get(key), bool):
                mcp[key] = mcp_raw[key]
    cfg["mcp"] = mcp

    # ---- shared folders (v2 list; falls back to the legacy single-folder fields)
    shares_raw = raw.get("shares")
    if shares_raw is None:
        shares_raw = []
        if isinstance(raw.get("folder"), str) and raw["folder"].strip():
            shares_raw = [
                _legacy_share(raw["folder"].strip(), raw.get("permissions"), raw.get("smb_anonymous", False))
            ]
    if not isinstance(shares_raw, list):
        raise UserError("共享文件夹配置格式不正确", "bad_shares")
    if len(shares_raw) > MAX_SHARES:
        raise UserError(f"最多只能添加 {MAX_SHARES} 个共享文件夹", "too_many_shares")
    if not shares_raw:
        raise UserError("请至少添加一个要共享的文件夹", "shares_empty")

    shares: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    used_names: set[str] = set()
    used_folders: set[str] = set()
    for idx, item in enumerate(shares_raw):
        pos = f"第 {idx + 1} 个共享文件夹" if len(shares_raw) > 1 else "共享文件夹"
        if not isinstance(item, dict):
            raise UserError(f"{pos}的配置格式不正确", "bad_shares")
        raw_folder = item.get("folder")
        if not isinstance(raw_folder, str) or not raw_folder.strip():
            raise UserError(f"{pos}还没有选择要共享的文件夹", "folder_empty")
        folder = normalize_folder_input(raw_folder)
        fkey = os.path.normcase(folder)
        if fkey in used_folders:
            raise UserError(f"同一个文件夹不能重复添加：{folder}", "folder_duplicate")
        used_folders.add(fkey)
        if not os.path.isdir(folder):
            raise UserError(f"共享文件夹不存在或不是文件夹：{folder}", "folder_missing")

        sid = item.get("id")
        if not isinstance(sid, str) or not SHARE_ID_RE.match(sid) or sid in used_ids:
            sid = new_share_id(used_ids)
        used_ids.add(sid)

        enabled = item.get("enabled", True)
        if not isinstance(enabled, bool):
            raise UserError(f"{pos}的启用开关必须是布尔值", "bad_enabled")
        web = item.get("web", True)
        smb = item.get("smb", True)
        if not isinstance(web, bool) or not isinstance(smb, bool):
            raise UserError(f"{pos}的共享方式开关必须是布尔值", "bad_method")
        if not web and not smb:
            raise UserError(
                f"「{share_label(folder)}」至少需要选择一种共享方式：网页/WebDAV/FTP 或 SMB", "share_no_method"
            )

        perms_raw = item.get("permissions")
        if not isinstance(perms_raw, list):
            raise UserError(f"{pos}的权限配置格式不正确", "bad_permissions")
        bad = [p for p in perms_raw if p not in PERM_ORDER]
        if bad:
            raise UserError(f"{pos}的权限配置包含未知权限项", "bad_permissions")
        perms = canonical_perms([str(x) for x in perms_raw])
        if not perms:
            raise UserError(f"{pos}请至少选择一项权限（建议“浏览与下载”或“上传文件”）", "perms_empty")
        if "r" not in perms and "w" not in perms:
            raise UserError(f"{pos}权限组合无效：请至少选择“浏览与下载”或“上传文件”", "perms_invalid")

        anon = item.get("smb_anonymous", False)
        if not isinstance(anon, bool):
            raise UserError("匿名 SMB 开关必须是布尔值", "bad_smb_anonymous")

        name_raw = item.get("smb_name", "")
        if name_raw is None:
            name_raw = ""
        if not isinstance(name_raw, str):
            raise UserError(f"{pos}的 SMB 共享名格式不正确", "bad_smb_name")
        name = name_raw.strip()
        if name:
            if len(name) > 80:
                raise UserError("SMB 共享名过长（最多 80 个字符）", "bad_smb_name")
            if SMB_NAME_BAD_RE.search(name):
                raise UserError('SMB 共享名不能包含 \\ / : * ? " < > | 等字符', "bad_smb_name")
            if name in (".", "..") or name.endswith("."):
                raise UserError("SMB 共享名不能是 . 或 ..，也不能以句点结尾", "bad_smb_name")
            if name.lower() in used_names:
                raise UserError(f"SMB 共享名不能重复：「{name}」已被其他文件夹使用，请换一个名称", "smb_name_dup")
        else:
            name = auto_smb_name(folder, used_names)
        used_names.add(name.lower())

        shares.append(
            {
                "id": sid,
                "folder": folder,
                "enabled": enabled,
                "permissions": perms,
                "web": web,
                "smb": smb,
                "smb_name": name,
                "smb_anonymous": anon,
            }
        )
    cfg["shares"] = shares

    se = raw.get("share_enabled", True)
    if not isinstance(se, bool):
        raise UserError("共享开关必须是布尔值", "bad_enabled")
    cfg["share_enabled"] = se
    return cfg


def _free_loopback_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])
    finally:
        s.close()


def _tcp_open(ip: str, port: int, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def _tftp_open(ip: str, port: int, timeout: float = 0.5) -> bool:
    """Probe a TFTP listener with a read request for a missing file; a live server answers ERROR."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(timeout)
        s.sendto(b"\x00\x01__cpp_probe__\x00octet\x00", (ip, port))
        data, _addr = s.recvfrom(516)
        return len(data) >= 4
    except OSError:
        return False
    finally:
        s.close()


def ftp_accounts(cfg: dict[str, Any]) -> list[tuple[str, str]]:
    """Accounts registered with copyparty: web-password account + optional FTP-only account.

    The FTP-only account is created entirely from the panel config; no Windows user
    account (and no manual copyparty config file) is required.
    """
    out: list[tuple[str, str]] = []
    if cfg.get("password"):
        out.append((FTP_USERNAME, cfg["password"]))
    fu = str(cfg.get("ftp_user") or "").strip()
    fp = str(cfg.get("ftp_password") or "")
    if fu and fp and cfg["protocols"]["ftp"]:
        out.append((fu, fp))
    return out


def ftp_credentials(cfg: dict[str, Any]) -> tuple[str, str, str]:
    """(username, password, label) that an FTP client should use."""
    fu = str(cfg.get("ftp_user") or "").strip()
    fp = str(cfg.get("ftp_password") or "")
    if fu and fp and cfg["protocols"]["ftp"]:
        return fu, fp, "面板自定义账号"
    if cfg.get("password"):
        return FTP_USERNAME, cfg["password"], "访问密码账号"
    return "anonymous", "k", "匿名"


def build_args(cfg: dict[str, Any], bind_ips: list[str], cert_files: tuple[str, str] | None, internal_web_port: int | None) -> list[str]:
    exe = copyparty_exe()
    if exe is None:
        raise UserError("未找到 copyparty.exe，安装可能不完整，请重新安装 CopyParty 面板", "core_missing")
    if not bind_ips:
        raise UserError("没有可用的监听网卡，请重新选择共享范围", "bind_missing")
    ips_csv = ",".join(bind_ips)
    prot = cfg["protocols"]
    active_web = prot["http"] or prot["https"] or prot["webdav"]
    web_shares = [sh for sh in cfg["shares"] if sh.get("enabled") and share_uses_web(cfg, sh)]
    if not web_shares:
        raise UserError("没有需要通过网页 / WebDAV / FTP 共享的文件夹", "no_web_shares")
    mounts = web_mounts_for(cfg)
    args: list[str] = [str(exe)]
    if active_web:
        args += ["-i", ips_csv, "-p", str(cfg["ports"]["web"])]
        if prot["http"] and not prot["https"]:
            args.append("--http-only")
        elif prot["https"] and not prot["http"]:
            args.append("--https-only")
    else:
        # copyparty always needs an HTTP listener. When the user disables every
        # web-facing protocol, keep an unadvertised loopback-only instance alive
        # so FTP/TFTP-only sharing still works.
        args += ["-i", "127.0.0.1", "-p", str(internal_web_port), "--http-only"]
    if prot["https"]:
        if not cert_files:
            raise UserError("HTTPS 证书未生成，无法启动", "cert_missing")
        args += ["--no-crt", "--cert", cert_files[0], "--certkey", cert_files[1]]
    else:
        args.append("--no-crt")
    if prot["webdav"] and any("d" in sh["permissions"] for sh in web_shares):
        args.append("--daw")

    # one volume per web folder: "-v SRC:MOUNT:FLAGS". A single folder is mounted
    # at the URL root (empty MOUNT); several folders each get a unique MOUNT name.
    accounts = ftp_accounts(cfg)
    # "rw" grants permissions to everyone ("*"); "rw,u1,u2" restricts the volume
    # to the named accounts, so an FTP login is required once an account exists.
    grant_users = ",".join(u for u, _ in accounts)
    for sh, mnt in mounts:
        spec = perm_string(sh["permissions"])
        if grant_users:
            spec += "," + grant_users
        args += ["-v", f"{copyparty_volume_src(sh['folder'])}:{mnt}:{spec}"]
    for user, passwd in accounts:
        args += ["-a", f"{user}:{passwd}"]
    if cfg.get("ftp_user") and prot["ftp"]:
        # Require USER+PASS pairs (copyparty otherwise ignores USER and only
        # looks at the password), so the panel-defined FTP account is real.
        args.append("--usernames")

    hist = hist_dir()
    hist.mkdir(parents=True, exist_ok=True)
    args += ["--hist", str(hist)]

    if prot["ftp"]:
        args += [
            "--ftp",
            str(cfg["ports"]["ftp"]),
            "--ftp-i",
            ips_csv,
            "--ftp4",
            "--ftp-pr",
            FTP_RANGE,
            "--ftp-banner",
            "CopyParty file transfer ready",
        ]
    if prot["tftp"]:
        args += [
            "--tftp",
            str(cfg["ports"]["tftp"]),
            "--tftp-i",
            ips_csv,
            "--tftp4",
            "--tftp-pr",
            FTP_RANGE,
        ]
    return args


def _redact_args(args: list[str]) -> list[str]:
    out: list[str] = []
    hide_next = False
    for a in args:
        if hide_next:
            out.append("***")
            hide_next = False
            continue
        if a == "-a":
            out.append(a)
            hide_next = True
        else:
            out.append(a)
    return out


def _mode_label(mode: str) -> str:
    return {
        "lan": "局域网共享",
        "overlay": "组网共享（虚拟局域网）",
        "both": "局域网 + 组网（同时开启）",
    }.get(mode, "局域网共享")


def build_endpoints(
    cfg: dict[str, Any], binds: list[dict[str, Any]], runtime: dict[str, Any] | None = None
) -> list[dict[str, Any]]:
    """Build one endpoint per enabled protocol, per bound adapter (LAN first, then overlay)."""
    prot = cfg["protocols"]
    port = cfg["ports"]["web"]
    multi = len(binds) > 1
    if runtime is not None:
        use_copyparty = bool(runtime.get("use_copyparty", True))
    else:
        use_copyparty = any(sh.get("enabled") and share_uses_web(cfg, sh) for sh in cfg["shares"])
    mounts = web_mounts_for(cfg) if use_copyparty else []
    ep_list_note = ""
    if len(mounts) > 1:
        ep_list_note = "；包含文件夹 " + "、".join("/" + mnt + "/" for _sh, mnt in mounts)
    eps: list[dict[str, Any]] = []
    for bind in binds:
        ip = bind["ip"]
        kind = bind.get("kind") or "lan"
        scope = "局域网" if kind == "lan" else "组网"
        sfx = "@" + kind if multi else ""
        label_sfx = "（" + scope + "）" if multi else ""
        desc_sfx = scope + "地址 · " if multi else ""
        if use_copyparty and prot["http"]:
            eps.append(
                {
                    "id": "http" + sfx,
                    "kind": "http",
                    "scope": kind,
                    "label": "网页访问" + label_sfx,
                    "badge": "HTTP",
                    "url": f"http://{ip}:{port}/",
                    "desc": desc_sfx + "浏览器直接打开，上传、预览或下载文件" + ep_list_note,
                    "qr": True,
                }
            )
        if use_copyparty and prot["https"]:
            eps.append(
                {
                    "id": "https" + sfx,
                    "kind": "https",
                    "scope": kind,
                    "label": "加密网页访问" + label_sfx,
                    "badge": "HTTPS",
                    "url": f"https://{ip}:{port}/",
                    "desc": desc_sfx + "自签名证书加密；首次访问时浏览器会提示不受信任" + ep_list_note,
                    "qr": True,
                }
            )
        if use_copyparty and prot["webdav"]:
            use_https = (not prot["http"]) and prot["https"]
            eps.append(
                {
                    "id": "webdav" + sfx,
                    "kind": "webdav",
                    "scope": kind,
                    "label": "WebDAV 网络磁盘" + label_sfx,
                    "badge": "WebDAV",
                    "url": f"{'https' if use_https else 'http'}://{ip}:{port}/",
                    "desc": desc_sfx + "在资源管理器或 WebDAV 客户端中映射为网络位置" + ep_list_note,
                    "qr": False,
                }
            )
        if use_copyparty and prot["ftp"]:
            eps.append(
                {
                    "id": "ftp" + sfx,
                    "kind": "ftp",
                    "scope": kind,
                    "label": "FTP 文件传输" + label_sfx,
                    "badge": "FTP",
                    "url": f"ftp://{ip}:{cfg['ports']['ftp']}/",
                    "desc": desc_sfx + f"FTP 客户端连接，被动端口 {FTP_RANGE}；登录账号 {ftp_credentials(cfg)[0]}",
                    "qr": True,
                }
            )
        if use_copyparty and prot["tftp"]:
            eps.append(
                {
                    "id": "tftp" + sfx,
                    "kind": "tftp",
                    "scope": kind,
                    "label": "TFTP 简易传输" + label_sfx,
                    "badge": "TFTP",
                    "url": f"tftp://{ip}:{cfg['ports']['tftp']}/",
                    "desc": desc_sfx + "UDP 简单文件传输，适合路由器、开发板等设备",
                    "qr": True,
                }
            )
    if prot.get("smb"):
        smb_shares = [sh for sh in cfg["shares"] if sh.get("enabled") and share_uses_smb(cfg, sh)]
        for bind in binds:
            ip = bind["ip"]
            kind = bind.get("kind") or "lan"
            scope = "局域网" if kind == "lan" else "组网"
            sfx = "@" + kind if multi else ""
            label_sfx = "（" + scope + "）" if multi else ""
            desc_sfx = scope + "地址 · " if multi else ""
            for sh in smb_shares:
                nm = sh["smb_name"]
                writable = smb_write_allowed(sh["permissions"])
                access = "读写" if writable else "只读"
                anon = bool(sh.get("smb_anonymous"))
                unc = f"\\\\{ip}\\{nm}"
                eps.append(
                    {
                        "id": f"smb-{sh['id']}{sfx}",
                        "kind": "smb",
                        "scope": kind,
                        "share_id": sh["id"],
                        "folder": sh["folder"],
                        "smb_name": nm,
                        "access": access,
                        "writable": writable,
                        "anonymous": anon,
                        "label": f"SMB · {share_label(sh['folder'])}" + label_sfx,
                        "badge": "SMB",
                        "url": f"smb://{ip}/{nm}",
                        "unc": unc,
                        "desc": (
                            f"{desc_sfx}{access}{' · 允许匿名' if anon else ' · Windows 账户登录'}"
                            f" · 文件夹 {share_label(sh['folder'])} · 资源管理器 {unc}；iPad 连接服务器 smb://{ip}/{nm}"
                        ),
                        "qr": False,
                    }
                )
    return eps


def build_qr_endpoints(endpoints: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    names = {
        "http": "网页访问 · HTTP",
        "https": "网页访问 · HTTPS（自签名）",
        "ftp": "FTP 文件传输",
        "tftp": "TFTP 简易传输",
    }
    for ep in endpoints:
        if not ep.get("qr"):
            continue
        eid = ep["id"]
        base = eid.split("@", 1)[0]
        label = names.get(base, ep["label"])
        scope = ep.get("scope", "")
        if "@" in eid:
            label += "（局域网）" if scope == "lan" else "（组网）"
        out.append({"id": eid, "label": label, "url": ep["url"], "scope": scope})
    return out


def build_share_info(cfg: dict[str, Any], runtime: dict[str, Any], endpoints: list[dict[str, Any]]) -> str:
    prot = cfg["protocols"]
    rt = runtime or {}
    binds = rt.get("binds") or []
    use_web = bool(rt.get("use_copyparty"))
    web_eps = [e for e in endpoints if e["kind"] in ("http", "https", "webdav")]
    smb_eps = [e for e in endpoints if e["kind"] == "smb"]

    def pick_web(eps: list[dict[str, Any]]) -> dict[str, Any] | None:
        for k in ("http", "https", "webdav"):
            for e in eps:
                if e["kind"] == k:
                    return e
        return None

    lines: list[str] = ["【CopyParty 共享信息】"]
    if len(binds) > 1:
        # one address per bound adapter so users on both networks know where to connect
        for bind in binds:
            kind = bind.get("kind") or "lan"
            scope = "局域网" if kind == "lan" else "组网"
            ep = pick_web([e for e in web_eps if e.get("scope") == kind])
            if ep is not None:
                lines.append(f"访问地址（{scope}）：{ep['url']}")
    elif web_eps:
        ep = pick_web(web_eps)
        if ep is not None:
            lines.append(f"访问地址：{ep['url']}")

    if use_web:
        mounts = web_mounts_for(cfg)
        base = ""
        primary = pick_web(web_eps)
        if primary is not None:
            base = primary["url"].rstrip("/")
        if len(mounts) == 1:
            sh = mounts[0][0]
            lines.append(f"网页/WebDAV 文件夹：{sh['folder']}（{describe_perms(sh['permissions'])}）")
        elif mounts:
            lines.append("网页/WebDAV 文件夹：")
            for sh, mnt in mounts:
                lines.append(f"  · {sh['folder']} → {base}/{mnt}/（{describe_perms(sh['permissions'])}）")

    for ep in endpoints:
        if ep["kind"] in ("ftp", "tftp"):
            lines.append(f"{ep['label']}：{ep['url']}")

    if smb_eps:
        lines.append(f"SMB 网络共享（固定端口 TCP {SMB_PORT}，防火墙已自动放行）：")
        for ep in smb_eps:
            login = "允许匿名" if ep.get("anonymous") else "需 Windows 账户登录"
            lines.append(
                f"  · {ep['label']}：{ep['url']}（{ep.get('access', '')}，{login}；资源管理器输入 {ep.get('unc', '')}）"
            )

    lines.append(f"分享范围：{_mode_label(cfg['mode'])}")
    names: list[str] = []
    if use_web:
        if prot["http"]:
            names.append("HTTP")
        if prot["https"]:
            names.append("HTTPS")
        if prot["webdav"]:
            names.append("WebDAV")
        if prot["ftp"]:
            names.append("FTP")
        if prot["tftp"]:
            names.append("TFTP")
    if smb_eps:
        names.append("SMB")
    lines.append("已启用协议：" + ("、".join(names) if names else "无"))
    if prot["webdav"] and use_web:
        lines.append("WebDAV：使用上面的网页地址即可映射（HTTP/HTTPS 均可）")
    if smb_eps:
        if any(ep.get("anonymous") for ep in smb_eps):
            lines.append("SMB 登录：标记「允许匿名」的共享无需用户名和密码（同一网络内任何设备都可访问，请仅在可信网络中使用）")
        if any(not ep.get("anonymous") for ep in smb_eps):
            lines.append("SMB 登录：其余 SMB 共享使用本机 Windows 账户的用户名和密码（不是下面的访问密码）；iPad/手机连接时选择“注册用户”")
        lines.append("SMB 提示：同一组网（Tailscale、ZeroTier 等）内的设备可用对应的组网地址访问 SMB")
    if cfg["password"]:
        smb_note = "；SMB 不使用此密码" if smb_eps else ""
        lines.append(f"访问密码：{cfg['password']}{smb_note}")
    else:
        lines.append("访问密码：无")
    if use_web and prot["ftp"]:
        user, passwd, label = ftp_credentials(cfg)
        lines.append(f"FTP 登录（{label}）：用户名 {user}，密码 {passwd}")
        if label == "匿名":
            lines.append("FTP 匿名说明：无需密码的 FTP 客户端可留空密码；这是 copyparty 的匿名约定，不需要创建 Windows 账户")
        if label == "面板自定义账号":
            lines.append("FTP 账号说明：此账号在面板中直接配置，不需要在 Windows 里新建用户；启用后网页/WebDAV 登录同样需要账号密码")
            if cfg["password"]:
                lines.append(f"网页登录：用户名 {FTP_USERNAME}，密码填 {FTP_USERNAME}:{cfg['password']}（也可用上面的 FTP 账号）")
            else:
                lines.append(f"网页登录：可用 FTP 账号 {user}:{passwd}")
    if prot["https"] and use_web:
        lines.append("提示：HTTPS 使用本机自签名证书，浏览器提示“不安全”时请选择“继续访问”。")
    return "\r\n".join(lines)


class Backend:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._op_lock = threading.RLock()
        self._pick_lock = threading.Lock()
        self._logs: deque[str] = deque(maxlen=700)
        self._proc: subprocess.Popen[bytes] | None = None
        self._job: JobGuard | None = None
        self._log_fh = None
        self._stopping = False
        self._notifier: Callable[[], None] | None = None
        self._quit_callback: Callable[[], None] | None = None
        self._shutting_down = False
        self.token = secrets.token_urlsafe(24)
        self.server_port: int | None = None
        self.panel_url = ""
        self.rev = 1
        self.state = "stopped"
        self.last_error = ""
        self.pid: int | None = None
        self.started_at: float | None = None
        self._active_runtime: dict[str, Any] | None = None
        self._active_config: dict[str, Any] | None = None
        self._active_endpoints: list[dict[str, Any]] = []
        self._smb_active = False
        self.config: dict[str, Any] = _blank_config()
        self.mcp_server: Any = None
        self.mcp_reload_cb: Callable[[], None] | None = None
        from app.mount import MountManager

        self.mounts = MountManager()
        self.data_dir = data_dir()
        self.first_run = False

        for line in tail_file(log_path(), 150):
            self._logs.append(line)
        self._load()

    # ------------------------------------------------------------------ config

    def _load(self) -> None:
        path = config_path()
        raw = read_json(path, None) if path.exists() else None
        if raw is None and path.exists():
            try:
                os.replace(path, path.with_suffix(".json.bad"))
            except OSError:
                pass
            LOG.warning("config.json was unreadable; backed up and reset")
        if raw is None:
            self.first_run = True
            cfg = _blank_config()
            cfg["shares"] = [_share_default(ensure_default_folder())]
            self.config = cfg
            try:
                atomic_write_json(path, cfg)
            except Exception:
                LOG.exception("failed to write initial config")
        else:
            cfg = _coerce_saved(raw)
            migrated = raw.get("version") != CONFIG_VERSION or not isinstance(raw.get("shares"), list)
            if not cfg["shares"]:
                cfg["shares"] = [_share_default(ensure_default_folder())]
                self.first_run = True
                migrated = True
            self.config = cfg
            if migrated:
                try:
                    atomic_write_json(path, cfg)
                except Exception:
                    LOG.exception("failed to write migrated config")
        LOG.info("backend initialized: data_dir=%s first_run=%s", self.data_dir, self.first_run)

    def _save_config(self, cfg: dict[str, Any]) -> None:
        atomic_write_json(config_path(), cfg)
        self.config = cfg
        self.rev += 1

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self.config)

    # ------------------------------------------------------------------ notify

    def set_notifier(self, cb: Callable[[], None] | None) -> None:
        self._notifier = cb

    def _notify(self) -> None:
        cb = self._notifier
        if cb:
            try:
                cb()
            except Exception:
                LOG.exception("notifier failed")

    # ------------------------------------------------------------ process mgmt

    def _resolve_runtime(self, cfg: dict[str, Any]) -> dict[str, Any]:
        enabled = [sh for sh in cfg["shares"] if sh.get("enabled")]
        if not enabled:
            raise UserError("没有启用的共享文件夹，请先添加或启用至少一个共享文件夹", "no_shares")
        for sh in enabled:
            if not os.path.isdir(sh["folder"]):
                raise UserError(f"共享文件夹不存在或已被移动：{sh['folder']}", "folder_missing")
        net = get_network(force=False, max_age=2.0)
        try:
            adapters = resolve_binds(cfg["mode"], cfg["bind_ip"], cfg.get("bind_ip_overlay", ""), net)
        except BindError as exc:
            raise UserError(exc.message, exc.code) from None
        bind_ips = [a["ip"] for a in adapters]
        binds = [
            {
                "ip": a["ip"],
                "name": a.get("name", ""),
                "kind": a.get("kind", cfg["mode"]),
                "tag": a.get("tag", ""),
            }
            for a in adapters
        ]
        multi = len(binds) > 1
        prot = cfg["protocols"]
        web_shares = [sh for sh in enabled if share_uses_web(cfg, sh)]
        smb_shares = [sh for sh in enabled if share_uses_smb(cfg, sh)]
        if not web_shares and not smb_shares:
            raise UserError(
                "已启用的文件夹都没有可用的共享方式：请开启对应协议，或为文件夹勾选「网页/WebDAV/FTP」或「SMB」",
                "no_methods",
            )
        # SMB-only setups never launch copyparty; Windows serves the shares natively
        use_copyparty = bool(web_shares)
        active_web = bool(use_copyparty and (prot["http"] or prot["https"] or prot["webdav"]))
        internal_web_port = None
        args: list[str] = []
        if use_copyparty:
            internal_web_port = None if active_web else _free_loopback_port()
            cert_files = ensure_cert(cert_dir(), bind_ips) if prot["https"] else None
            args = build_args(cfg, bind_ips, cert_files, internal_web_port)
        tcp_ports: list[int] = []
        if active_web:
            tcp_ports.append(int(cfg["ports"]["web"]))
        if use_copyparty and prot["ftp"]:
            tcp_ports.append(int(cfg["ports"]["ftp"]))
        tftp_port = int(cfg["ports"]["tftp"]) if (use_copyparty and prot["tftp"]) else None
        smb_items = [
            {
                "name": sh["smb_name"],
                "folder": sh["folder"],
                "writable": smb_write_allowed(sh["permissions"]),
                "anonymous": bool(sh.get("smb_anonymous")),
            }
            for sh in smb_shares
        ]
        display = " + ".join(f"{b['name']}（{b['ip']}）" for b in binds)
        return {
            "bind_ip": bind_ips[0],
            "bind_ips": bind_ips,
            "binds": binds,
            "bind_name": " + ".join(b["name"] for b in binds),
            "bind_kind": "both" if multi else binds[0]["kind"],
            "bind_tag": "局域网 + 组网" if multi else binds[0].get("tag", ""),
            "bind_display": display,
            "mode": cfg["mode"],
            "args": args,
            "use_copyparty": use_copyparty,
            "web_share_ids": [sh["id"] for sh in web_shares],
            "smb_share_ids": [sh["id"] for sh in smb_shares],
            "smb_items": smb_items,
            "tcp_ports": tcp_ports,
            "tftp_port": tftp_port,
            "internal_web_port": internal_web_port,
            "smb_share": smb_items[0]["name"] if smb_items else None,
            "smb_write": bool(smb_items and smb_items[0]["writable"]),
            "smb_anonymous": any(i["anonymous"] for i in smb_items),
        }

    def _reader(self, proc: subprocess.Popen[bytes], fh) -> None:
        try:
            while True:
                raw = proc.stdout.readline() if proc.stdout else b""
                if not raw:
                    break
                text = raw.decode("utf-8", errors="replace")
                line = strip_ansi(text).replace("\x00", "").rstrip("\r\n")
                with self._lock:
                    self._logs.append(line)
                try:
                    fh.write((line + "\n").encode("utf-8", errors="replace"))
                except Exception:
                    pass
        except Exception:
            LOG.exception("log reader stopped")
        finally:
            try:
                if proc.stdout:
                    proc.stdout.close()
            except Exception:
                pass
            try:
                fh.close()
            except Exception:
                pass
            self._on_process_exit(proc)

    def _recent_logs(self, n: int = 6) -> list[str]:
        with self._lock:
            lines = [x for x in self._logs if x.strip()]
        return lines[-n:]

    def _on_process_exit(self, proc: subprocess.Popen[bytes]) -> None:
        changed = False
        with self._lock:
            if self._proc is not proc or self._stopping:
                return
            rc = proc.poll()
            self._proc = None
            job = self._job
            self._job = None
            self.pid = None
            self.started_at = None
            self._active_runtime = None
            self._active_config = None
            self._active_endpoints = []
            self.state = "error"
            tail = [x for x in self._logs if x.strip()][-2:]
            detail = (" 最近日志：" + " / ".join(x[:140] for x in tail)) if tail else ""
            self.last_error = f"共享服务意外退出（退出码 {rc}）。{detail}".strip()
            changed = True
        if job is not None:
            job.close()
        if changed:
            LOG.warning("copyparty exited unexpectedly: %s", self.last_error)
            self._notify()

    def _wait_ready(
        self, proc: subprocess.Popen[bytes], runtime: dict[str, Any], timeout: float = 22.0
    ) -> bool:
        bind_ips = runtime.get("bind_ips") or [runtime["bind_ip"]]
        tcp_ports = runtime["tcp_ports"]
        tftp_port = runtime.get("tftp_port")
        internal_port = runtime.get("internal_web_port")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return False
            # copyparty starts all listeners in parallel workers; every bound address must answer
            ok = all(_tcp_open(ip, p) for ip in bind_ips for p in tcp_ports)
            if ok and internal_port:
                # the hidden loopback HTTP listener is bound to 127.0.0.1, never to the LAN/overlay IPs
                ok = _tcp_open("127.0.0.1", int(internal_port))
            if ok and tftp_port:
                ok = all(_tftp_open(ip, tftp_port) for ip in bind_ips)
            if ok:
                time.sleep(0.12)
                return proc.poll() is None
            time.sleep(0.16)
        return False

    def _deactivate_smb(self) -> None:
        if not (self._smb_active or smb_anonymous_marker_exists()):
            self._smb_active = False
            return
        try:
            ok, msg = remove_smb_share()
            if ok:
                LOG.info("smb cleanup: %s", msg)
            else:
                LOG.warning("smb cleanup failed: %s", msg)
        except Exception:
            LOG.exception("smb cleanup failed")
        self._smb_active = False

    def _activate_smb(self, cfg: dict[str, Any], runtime: dict[str, Any]) -> None:
        items = list(runtime.get("smb_items") or [])
        if not items:
            self._deactivate_smb()
            return
        ok, msg, failed = apply_smb_shares(items)
        if not ok:
            # make sure any partially created shares are rolled back by the caller's cleanup
            self._smb_active = True
            if failed:
                label_by_name = {it["name"].lower(): share_label(it["folder"]) for it in items}
                parts: list[str] = []
                for f in failed:
                    nm = str(f.get("name") or "")
                    em = str(f.get("message") or "").strip() or "未知错误"
                    if nm == "*anon":
                        parts.append(f"匿名 SMB 系统策略：{em}")
                    elif nm == "*" or not nm:
                        parts.append(em)
                    else:
                        key = nm.lower()
                        if key == "*anon":
                            parts.append(f"匿名 SMB 系统策略：{em}")
                        else:
                            parts.append(f"{label_by_name.get(key, nm)}：{em}")
                text = "SMB 共享配置失败：" + "；".join(parts)
            else:
                text = msg if msg.startswith("SMB") else f"SMB 共享配置失败：{msg}"
            raise UserError(text, "smb_failed")
        self._smb_active = True
        with self._lock:
            self._logs.append("[panel] " + msg)
        LOG.info("smb: %s", msg)

    def _start_service_sync(self) -> bool:
        with self._op_lock:
            if self._shutting_down:
                return False
            cfg = self.get_config()
            if not any(sh.get("enabled") for sh in cfg["shares"]):
                # nothing enabled: stop everything cleanly instead of showing an error
                self._stop_service_sync(notify=True)
                return True
            self._stop_service_sync(notify=False, keep_smb=True)
            with self._lock:
                self.state = "starting"
                self.last_error = ""
                self.pid = None
                self.started_at = None
            self._notify()
            proc: subprocess.Popen[bytes] | None = None
            fh = None
            runtime: dict[str, Any] = {}
            try:
                runtime = self._resolve_runtime(cfg)
                self._activate_smb(cfg, runtime)
                endpoints = build_endpoints(cfg, runtime["binds"], runtime)
                if not runtime.get("use_copyparty"):
                    # pure-SMB mode: Windows serves the shares, no copyparty process needed
                    with self._lock:
                        self._active_runtime = runtime
                        self._active_config = copy.deepcopy(cfg)
                        self._active_endpoints = endpoints
                        self.started_at = time.time()
                        self._stopping = False
                        self.state = "running"
                        self.last_error = ""
                    LOG.info(
                        "service ready in SMB-only mode (shares: %s)",
                        ", ".join(it["name"] for it in runtime.get("smb_items") or []),
                    )
                    self._notify()
                    return True
                exe = Path(runtime["args"][0])
                lp = log_path()
                lp.parent.mkdir(parents=True, exist_ok=True)
                try:
                    if lp.exists() and lp.stat().st_size > 2_000_000:
                        backup = lp.with_name(lp.name + ".1")
                        os.replace(lp, backup)
                except OSError:
                    pass
                fh = open(lp, "ab", buffering=0)
                fh.write(
                    (
                        "\n===== CopyParty Panel 启动 copyparty "
                        + time.strftime("%Y-%m-%d %H:%M:%S")
                        + " =====\n"
                    ).encode("utf-8")
                )
                LOG.info("starting copyparty: %s", " ".join(_redact_args(runtime["args"])))
                env = os.environ.copy()
                env["PYTHONUTF8"] = "1"
                env["PYTHONIOENCODING"] = "utf-8"
                proc = subprocess.Popen(
                    runtime["args"],
                    cwd=str(exe.parent),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    env=env,
                    creationflags=CREATE_NO_WINDOW,
                )
                job = JobGuard()
                job.assign(proc.pid, int(getattr(proc, "_handle", 0) or 0))
                with self._lock:
                    self._proc = proc
                    self._job = job
                    self.pid = proc.pid
                    self.started_at = time.time()
                    self._active_runtime = runtime
                    self._active_config = copy.deepcopy(cfg)
                    self._active_endpoints = endpoints
                    self._stopping = False
                threading.Thread(target=self._reader, args=(proc, fh), daemon=True, name="copyparty-log").start()
            except Exception as exc:
                if fh is not None:
                    try:
                        fh.close()
                    except Exception:
                        pass
                if proc is not None:
                    kill_process_tree(proc)
                try:
                    self._deactivate_smb()
                except Exception:
                    LOG.exception("smb cleanup after start failure failed")
                msg = exc.message if isinstance(exc, UserError) else f"启动共享服务失败：{exc}"
                with self._lock:
                    self._proc = None
                    self._job = None
                    self.pid = None
                    self.started_at = None
                    self._active_runtime = None
                    self._active_config = None
                    self._active_endpoints = []
                    self.state = "error"
                    self.last_error = msg
                LOG.error("start failed: %s", msg)
                self._notify()
                return False

            ready = self._wait_ready(proc, runtime)
            if ready and proc.poll() is None:
                with self._lock:
                    if self._proc is proc:
                        self.state = "running"
                        self.last_error = ""
                LOG.info("copyparty is ready on %s (pid=%s)", ", ".join(runtime.get("bind_ips") or [runtime["bind_ip"]]), proc.pid)
                self._notify()
                return True

            # failure: process died or readiness timed out
            rc = proc.poll()
            with self._lock:
                stopping = self._stopping
                job = self._job
            if job is not None:
                job.terminate()
            kill_process_tree(proc)
            try:
                self._deactivate_smb()
            except Exception:
                LOG.exception("smb cleanup after readiness failure failed")
            tail = self._recent_logs(3)
            detail = (" 最近日志：" + " / ".join(x[:150] for x in tail)) if tail else ""
            if rc is not None:
                msg = f"共享服务启动失败（退出码 {rc}）。{detail}".strip()
            else:
                msg = f"共享服务启动超时（22 秒内端口未就绪）。{detail}".strip()
            if not stopping:
                with self._lock:
                    if self._proc is proc:
                        self._proc = None
                        self._job = None
                        self.pid = None
                        self.started_at = None
                        self._active_runtime = None
                        self._active_config = None
                        self._active_endpoints = []
                        self.state = "error"
                        self.last_error = msg
                LOG.error("start failed: %s", msg)
                self._notify()
            return False

    def _stop_service_sync(self, notify: bool = True, keep_smb: bool = False) -> None:
        with self._op_lock:
            with self._lock:
                proc = self._proc
                job = self._job
                self._stopping = True
            if job is not None:
                job.terminate()
            if proc is not None:
                try:
                    kill_process_tree(proc)
                except Exception:
                    LOG.exception("failed to stop copyparty process")
            with self._lock:
                self._proc = None
                self._job = None
                self.pid = None
                self.started_at = None
                self._active_runtime = None
                self._active_config = None
                self._active_endpoints = []
                self._stopping = False
                self.state = "stopped"
                self.last_error = ""
            if not keep_smb:
                try:
                    self._deactivate_smb()
                except Exception:
                    LOG.exception("smb cleanup failed during stop")
            if notify:
                self._notify()

    # --------------------------------------------------------------- operations

    def apply_config(self, raw: dict[str, Any]) -> dict[str, Any]:
        with self._op_lock:
            net = get_network(force=False, max_age=2.0)
            with self._lock:
                prev_mcp = copy.deepcopy((self.config.get("mcp") or {}))
            cfg = validate_config(raw, net=net, manager_port=self.server_port)
            try:
                self._save_config(cfg)
            except Exception as exc:
                raise UserError(f"保存配置失败：{exc}", "save_failed") from None
            if cfg["share_enabled"]:
                self._start_service_sync()
            else:
                self._stop_service_sync(notify=True)
            if (cfg.get("mcp") or {}) != prev_mcp and self.mcp_reload_cb is not None:
                try:
                    self.mcp_reload_cb()
                except Exception:
                    LOG.exception("MCP reload after config change failed")
            return self.get_status()

    def set_service_enabled(self, enabled: bool) -> dict[str, Any]:
        if not isinstance(enabled, bool):
            raise UserError("参数错误", "bad_request")
        with self._op_lock:
            with self._lock:
                cfg = copy.deepcopy(self.config)
            if enabled:
                net = get_network(force=False, max_age=2.0)
                cfg = validate_config(cfg, net=net, manager_port=self.server_port)
                cfg["share_enabled"] = True
                self._save_config(cfg)
                self._start_service_sync()
            else:
                cfg["share_enabled"] = False
                try:
                    self._save_config(cfg)
                except Exception as exc:
                    raise UserError(f"保存配置失败：{exc}", "save_failed") from None
                self._stop_service_sync(notify=True)
            return self.get_status()

    def set_share_enabled(self, share_id: Any, enabled: Any) -> dict[str, Any]:
        """Enable or disable a single shared folder, keeping the other folders as configured."""
        if not isinstance(share_id, str) or not share_id or not isinstance(enabled, bool):
            raise UserError("参数错误", "bad_request")
        with self._op_lock:
            with self._lock:
                cfg = copy.deepcopy(self.config)
            target = None
            for sh in cfg["shares"]:
                if sh["id"] == share_id:
                    target = sh
                    break
            if target is None:
                raise UserError("找不到要操作的共享文件夹，请刷新页面后重试", "share_not_found")
            if bool(target.get("enabled", True)) == enabled:
                return self.get_status()
            target["enabled"] = enabled
            try:
                self._save_config(cfg)
            except Exception as exc:
                raise UserError(f"保存配置失败：{exc}", "save_failed") from None
            runnable = any(
                sh.get("enabled") and (share_uses_web(cfg, sh) or share_uses_smb(cfg, sh)) for sh in cfg["shares"]
            )
            if cfg["share_enabled"] and runnable:
                self._start_service_sync()
            elif cfg["share_enabled"]:
                # enabled folders remain but none has a usable sharing method -> stop cleanly
                self._stop_service_sync(notify=True)
            else:
                self._notify()
            return self.get_status()

    def toggle_service_async(self) -> None:
        threading.Thread(target=self._toggle_worker, daemon=True, name="toggle-service").start()

    def _toggle_worker(self) -> None:
        try:
            running = self.state in ("running", "starting")
            self.set_service_enabled(not running)
        except UserError as exc:
            self._set_error_notice(exc.message)
        except Exception as exc:
            LOG.exception("toggle service failed")
            self._set_error_notice(f"切换共享状态失败：{exc}")

    def _set_error_notice(self, message: str) -> None:
        with self._lock:
            self.last_error = message
            if self.state in ("stopped", "starting"):
                self.state = "error"
        self._notify()

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            cfg = copy.deepcopy(self.config)
            state = self.state
            active_rt = copy.deepcopy(self._active_runtime) if state in ("running", "starting") else None
            active_cfg = copy.deepcopy(self._active_config) if state in ("running", "starting") else None
            endpoints = copy.deepcopy(self._active_endpoints) if state == "running" else []
            qr_endpoints = build_qr_endpoints(endpoints) if state == "running" else []
            share_info = build_share_info(active_cfg, active_rt, endpoints) if state == "running" and active_cfg and active_rt else ""
            uptime = (time.time() - self.started_at) if state == "running" and self.started_at else 0
            active_public = None
            if active_rt:
                active_public = {
                    "bind_ip": active_rt["bind_ip"],
                    "bind_ips": list(active_rt.get("bind_ips") or [active_rt["bind_ip"]]),
                    "binds": copy.deepcopy(active_rt.get("binds") or []),
                    "bind_display": active_rt.get("bind_display") or f"{active_rt['bind_name']}（{active_rt['bind_ip']}）",
                    "bind_name": active_rt["bind_name"],
                    "bind_kind": active_rt["bind_kind"],
                    "bind_tag": active_rt["bind_tag"],
                    "mode": active_rt["mode"],
                    "use_copyparty": bool(active_rt.get("use_copyparty")),
                    "smb_items": copy.deepcopy(active_rt.get("smb_items") or []),
                }
            pid = self.pid
            started_at = self.started_at
            error = self.last_error
            rev = self.rev
            smb_active = self._smb_active
            live_rt = active_rt if (state == "running" and active_rt and active_cfg) else None
            live_web_ids = set(live_rt.get("web_share_ids") or []) if live_rt else set()
            live_smb_ids = set(live_rt.get("smb_share_ids") or []) if live_rt else set()
            live_items = list(live_rt.get("smb_items") or []) if live_rt else []
            share_states = [
                {
                    "id": sh["id"],
                    "folder_exists": os.path.isdir(sh["folder"]),
                    "web_active": sh["id"] in live_web_ids,
                    "smb_active": sh["id"] in live_smb_ids,
                }
                for sh in cfg["shares"]
            ]
        smb_shares_out = (
            [
                {
                    "name": it.get("name", ""),
                    "folder": it.get("folder", ""),
                    "writable": bool(it.get("writable")),
                    "anonymous": bool(it.get("anonymous")),
                }
                for it in live_items
            ]
            if smb_active and live_items
            else []
        )
        return {
            "ok": True,
            "app": {
                "name": APP_NAME,
                "version": APP_VERSION,
                "upstream_version": UPSTREAM_VERSION,
                "autostart": get_autostart(),
                "admin": is_admin(),
                "data_dir": str(self.data_dir),
                "install_dir": str(install_root()),
                "panel_url": self.panel_url,
                "folder_exists": all(os.path.isdir(s["folder"]) for s in cfg["shares"]) if cfg["shares"] else True,
            },
            "smb": {
                "share": smb_shares_out[0]["name"] if smb_shares_out else "",
                "port": SMB_PORT,
                "active": smb_active,
                "anonymous": any(s["anonymous"] for s in smb_shares_out),
                "firewall_rule": SMB_FIREWALL_RULE,
                "shares": smb_shares_out,
            },
            "shares": share_states,
            "state": state,
            "running": state == "running",
            "enabled": cfg["share_enabled"],
            "rev": rev,
            "config": cfg,
            "active": active_public,
            "endpoints": endpoints,
            "qr_endpoints": qr_endpoints,
            "share_info": share_info,
            "mcp": self.mcp_server.describe() if self.mcp_server is not None else {"enabled": bool((cfg.get("mcp") or {}).get("enabled", True)), "port": 0, "urls": [], "skipped": []},
            "permission_summary": permission_summary(cfg),
            "pid": pid,
            "started_at": started_at,
            "uptime_sec": int(uptime),
            "error": error,
            "presets": PERM_PRESETS,
            "permission_meta": PERMISSION_META,
        }

    def get_mounts(self) -> dict[str, Any]:
        return {"ok": True, "mounts": self.mounts.list(), "meta": self.mounts.meta()}

    def mount_action(self, payload: dict[str, Any]) -> dict[str, Any]:
        action = str(payload.get("action") or "")
        if action == "create":
            return self.mounts.create(payload)
        if action == "update":
            return self.mounts.update(str(payload.get("id") or ""), payload)
        if action == "remove":
            return self.mounts.remove(str(payload.get("id") or ""))
        if action == "set_enabled":
            return self.mounts.set_enabled(str(payload.get("id") or ""), bool(payload.get("enabled")))
        if action == "install_winfsp":
            from app.mount import install_winfsp

            ok, msg = install_winfsp()
            return {"ok": ok, "message": msg, "meta": self.mounts.meta()}
        raise UserError("未知的挂载操作", "bad_mount_action")

    def get_network_payload(self, force: bool = False) -> dict[str, Any]:
        net = get_network(force=force, max_age=0.0 if force else 3.0)
        return {"ok": True, **net}

    def get_logs(self, tail: int = 250) -> dict[str, Any]:
        try:
            n = max(1, min(int(tail), 700))
        except (TypeError, ValueError):
            n = 250
        with self._lock:
            lines = list(self._logs)[-n:]
            state = self.state
            pid = self.pid
        return {"ok": True, "logs": lines, "state": state, "pid": pid, "log_file": str(log_path())}

    def set_autostart(self, enabled: bool) -> dict[str, Any]:
        if not isinstance(enabled, bool):
            raise UserError("参数错误", "bad_request")
        try:
            set_autostart(enabled)
        except Exception as exc:
            raise UserError(f"设置开机自启失败：{exc}", "autostart_failed") from None
        return {"ok": True, "autostart": get_autostart()}

    def pick_folder(self, initial: str = "") -> str:
        if not self._pick_lock.acquire(timeout=0.2):
            raise UserError("文件夹选择窗口已经打开，请先完成当前选择", "picker_busy")
        try:
            init = initial if isinstance(initial, str) and os.path.isdir(initial) else str(Path.home())
            try:
                return pick_folder(init)
            except Exception as exc:
                raise UserError(f"无法打开文件夹选择窗口：{exc}", "picker_failed") from None
        finally:
            self._pick_lock.release()

    def open_target(self, target: str) -> None:
        if target == "share":
            with self._lock:
                state = self.state
                eps = copy.deepcopy(self._active_endpoints)
            if state != "running" or not eps:
                raise UserError("共享尚未启动，启动后才能打开共享页面", "not_running")
            web = next((e for e in eps if e["kind"] in ("http", "https")), None)
            if web is not None:
                open_url(web["url"])
                return
            webdav = next((e for e in eps if e["kind"] == "webdav"), None)
            if webdav is not None:
                open_url(webdav["url"])
                return
            smb = next((e for e in eps if e["kind"] == "smb" and e.get("unc")), None)
            if smb is not None:
                open_folder(smb["unc"])
                return
            other = next((e for e in eps if e["kind"] in ("ftp", "tftp")), eps[0])
            if other.get("unc"):
                open_folder(other["unc"])
            else:
                open_url(other["url"])
        elif target == "data":
            open_folder(self.data_dir)
        elif target == "upstream":
            open_url(f"https://github.com/9001/copyparty/releases/tag/{UPSTREAM_VERSION}")
        elif target == "tailscale":
            open_url("https://tailscale.com/download")
        elif target == "zerotier":
            open_url("https://www.zerotier.com/download/")
        elif target == "radmin":
            open_url("https://www.radmin-vpn.com/")
        elif target == "dashboard":
            self.open_dashboard()
        else:
            raise UserError("未知的打开目标", "bad_target")

    def open_dashboard(self) -> None:
        if self.panel_url:
            open_dashboard_url(self.panel_url)

    def primary_endpoint(self) -> dict[str, Any] | None:
        with self._lock:
            if self.state != "running" or not self._active_endpoints:
                return None
            return copy.deepcopy(self._active_endpoints[0])

    def copy_primary_link(self) -> str | None:
        ep = self.primary_endpoint()
        if not ep:
            return None
        copy_text(ep["url"])
        return ep["url"]

    def firewall_repair(self) -> tuple[bool, str]:
        exe = copyparty_exe()
        if exe is None:
            return False, "未找到 copyparty.exe，无法配置防火墙"
        ok1, msg1 = repair_firewall(FIREWALL_RULE, exe)
        ok2, msg2 = ensure_smb_firewall()
        if ok1 and ok2:
            return True, "防火墙规则已生效：已允许 copyparty.exe 与 SMB（TCP 445）通过 Windows 防火墙，覆盖全部网络配置文件。"
        if ok1 and not ok2:
            return False, f"copyparty.exe 规则已生效，但 SMB 规则失败：{msg2}"
        if ok2 and not ok1:
            return False, f"SMB（TCP 445）规则已生效，但 copyparty.exe 规则失败：{msg1}"
        return False, f"{msg1}；{msg2}"

    def set_quit_callback(self, cb: Callable[[], None]) -> None:
        self._quit_callback = cb

    def request_quit(self) -> None:
        cb = self._quit_callback
        if cb:
            cb()

    def shutdown(self) -> None:
        if self._shutting_down:
            return
        self._shutting_down = True
        try:
            self.mounts.unmount_all()
        except Exception:
            LOG.exception("error while unmounting drives during shutdown")
        try:
            self._stop_service_sync(notify=False)
        except Exception:
            LOG.exception("error while stopping service during shutdown")
        LOG.info("backend shut down")


# imported late to avoid shadowing the method name `open_dashboard`
from app.winutil import open_dashboard as open_dashboard_url  # noqa: E402
