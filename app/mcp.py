"""MCP (Model Context Protocol) server for agent remote control.

Two channels share one tool set:

- HTTP endpoint: an extra HTTP server inside the tray process listening on
  127.0.0.1 plus the LAN / overlay adapter IPs (per config), token-authenticated.
  Agents fill in ``http://<ip>:<port>/mcp`` + the panel token.
- stdio channel: ``CopyPartyPanel.exe --mcp`` speaks JSON-RPC over stdin/stdout
  and forwards tool calls to the running panel via its local HTTP API.

Tool calls mutate configuration through the exact same Backend methods the
management UI uses, so validation, SMB / firewall side effects and restart
behaviour stay identical.
"""
from __future__ import annotations

import copy
import json
import logging
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib import request as urlrequest

from app import APP_NAME, APP_VERSION
from app.backend import PERM_PRESETS, UserError

LOG = logging.getLogger(__name__)

MCP_PORT_RANGE = range(39250, 39261)
MCP_PROTOCOL_VERSION = "2024-11-05"
MCP_SUPPORTED_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18"}
MAX_BODY = 1024 * 1024

# --------------------------------------------------------------------------- tools

_PERM_LABELS = {"r": "浏览与下载", "w": "上传", "m": "移动", "d": "删除", "a": "管理面板", ".": "查看隐藏文件"}
_PERM_KEYS = ["r", "w", "m", "d", "a", "."]
_PRESET_IDS = [p["id"] for p in PERM_PRESETS]


def _resolve_perms(args: dict[str, Any], *, default: list[str] | None = None) -> list[str] | None:
    """Resolve the `permissions` / `preset` arguments into a permission list.

    Returns None when neither argument was supplied and `default` is None.
    """
    perms = args.get("permissions")
    preset = args.get("preset")
    if perms is not None and preset:
        raise UserError("permissions 与 preset 只能指定一个", "bad_permissions")
    if preset:
        key = str(preset).strip().lower()
        found = next((p for p in PERM_PRESETS if p["id"] == key), None)
        if found is None:
            raise UserError(f"未知的权限预设：{preset}（可选 {' / '.join(_PRESET_IDS)}）", "bad_preset")
        return list(found["perms"])
    if perms is None:
        return list(default) if default is not None else None
    if not isinstance(perms, list) or not perms:
        raise UserError("permissions 必须是包含至少一项权限的数组", "bad_permissions")
    out = [str(p) for p in perms]
    bad = [p for p in out if p not in _PERM_KEYS]
    if bad:
        raise UserError(
            f"未知的权限项：{', '.join(bad)}（可选 {' / '.join(_PERM_KEYS)}：r 浏览下载 / w 上传 / m 移动 / d 删除 / a 管理面板 / . 查看隐藏文件）",
            "bad_permissions",
        )
    return out

_TOOLS: list[dict[str, Any]] = [
    {
        "name": "get_status",
        "description": "查询面板与共享服务当前状态：是否运行、启用的协议与端口、全部连接与端点地址、MCP 自身信息、开机自启与数据目录。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_network",
        "description": (
            "查询本机网卡：局域网网卡、组网（Tailscale / ZeroTier / EasyTier 等）网卡及各自 IP、网关、"
            "推荐使用的地址。用于给 update_settings 的 bind_ip / bind_ip_overlay 挑选网卡；"
            "传 refresh=true 可强制重新扫描（等同界面「重新扫描」）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"refresh": {"type": "boolean", "description": "是否强制重新扫描网卡（默认 false）"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "list_connections",
        "description": "列出全部共享连接（文件夹）及其启用状态、共享方式、权限与 SMB 名称。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "get_connection_info",
        "description": "查询连接信息：可访问的 URL 列表、二维码文本与完整分享说明。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "连接 id，可省略（返回全部）"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "add_connection",
        "description": (
            "新增一个共享连接（文件夹）。一次配齐：文件夹、共享方式、权限、SMB 名称、匿名 SMB、启用状态。"
            "权限可用 permissions（r 浏览下载 / w 上传 / m 移动 / d 删除 / a 管理面板 / . 查看隐藏文件）"
            "或 preset（read 只读 / upload 仅上传 / readwrite 上传下载 / modify 读写管理 / full 完全管理）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "folder": {"type": "string", "description": "要共享的本地文件夹完整路径，如 D:\\Media"},
                "web": {"type": "boolean", "description": "是否通过网页/WebDAV/FTP 共享（默认 true）"},
                "smb": {"type": "boolean", "description": "是否通过 Windows 原生 SMB 共享（默认 false）"},
                "permissions": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["r", "w", "m", "d", "a", "."]},
                    "description": "权限组合：r 浏览下载 / w 上传 / m 移动 / d 删除 / a 管理面板 / . 查看隐藏文件（默认 [\"r\",\"w\"]）",
                },
                "preset": {
                    "type": "string",
                    "enum": ["read", "upload", "readwrite", "modify", "full"],
                    "description": "权限预设（与 permissions 二选一）：read 只读浏览 / upload 仅上传 / readwrite 上传下载 / modify 读写管理 / full 完全管理",
                },
                "smb_name": {"type": "string", "description": "SMB 共享名，留空自动命名"},
                "smb_anonymous": {"type": "boolean", "description": "该文件夹是否允许匿名 SMB 访问（默认 false）"},
                "enabled": {"type": "boolean", "description": "是否立即启用该连接（默认 true）"},
            },
            "required": ["folder"],
            "additionalProperties": False,
        },
    },
    {
        "name": "update_connection",
        "description": (
            "修改一个已有连接的配置：文件夹路径、共享方式、权限（permissions 或 preset）、SMB 名称、匿名开关、启用状态。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "连接 id"},
                "folder": {"type": "string"},
                "web": {"type": "boolean"},
                "smb": {"type": "boolean"},
                "permissions": {"type": "array", "items": {"type": "string", "enum": ["r", "w", "m", "d", "a", "."]}},
                "preset": {"type": "string", "enum": ["read", "upload", "readwrite", "modify", "full"]},
                "smb_name": {"type": "string"},
                "smb_anonymous": {"type": "boolean"},
                "enabled": {"type": "boolean"},
            },
            "required": ["id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "remove_connection",
        "description": "删除一个共享连接（按 id）。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "连接 id"}},
            "required": ["id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "set_connection_enabled",
        "description": "启用或停用一个连接（保留配置，只切换开关）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "连接 id"},
                "enabled": {"type": "boolean", "description": "true 启用 / false 停用"},
            },
            "required": ["id", "enabled"],
            "additionalProperties": False,
        },
    },
    {
        "name": "set_service_enabled",
        "description": "启动或停止整个共享服务（全局开关）。",
        "inputSchema": {
            "type": "object",
            "properties": {"enabled": {"type": "boolean", "description": "true 启动 / false 停止"}},
            "required": ["enabled"],
            "additionalProperties": False,
        },
    },
    {
        "name": "update_settings",
        "description": (
            "修改全局设置：共享范围 mode（lan/overlay/both）、网卡 bind_ip / bind_ip_overlay、"
            "协议 protocols（http/https/webdav/ftp/tftp/smb）、端口 ports、访问密码 password、"
            "FTP 独立账号 ftp_user/ftp_password、全局启停 share_enabled、MCP 开关 mcp。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "mode": {"type": "string", "enum": ["lan", "overlay", "both"]},
                "bind_ip": {"type": "string", "description": "局域网网卡 IP，留空自动选择"},
                "bind_ip_overlay": {"type": "string", "description": "组网网卡 IP，留空自动选择"},
                "protocols": {
                    "type": "object",
                    "properties": {
                        "http": {"type": "boolean"},
                        "https": {"type": "boolean"},
                        "webdav": {"type": "boolean"},
                        "ftp": {"type": "boolean"},
                        "tftp": {"type": "boolean"},
                        "smb": {"type": "boolean"},
                    },
                    "additionalProperties": False,
                },
                "ports": {
                    "type": "object",
                    "properties": {
                        "web": {"type": "integer"},
                        "ftp": {"type": "integer"},
                        "tftp": {"type": "integer"},
                    },
                    "additionalProperties": False,
                },
                "password": {"type": "string", "description": "网页/WebDAV/FTP 访问密码，空字符串表示无密码"},
                "ftp_user": {"type": "string", "description": "FTP 独立账号；留空表示沿用默认账号 share（网页访问密码）"},
                "ftp_password": {"type": "string", "description": "FTP 独立账号密码（ftp_user 非空时必填）"},
                "share_enabled": {"type": "boolean", "description": "全局共享开关"},
                "mcp": {
                    "type": "object",
                    "properties": {
                        "enabled": {"type": "boolean"},
                        "allow_lan": {"type": "boolean", "description": "允许局域网访问 MCP（默认 true）"},
                        "allow_overlay": {"type": "boolean", "description": "允许组网访问 MCP（默认 true）"},
                    },
                    "additionalProperties": False,
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "get_logs",
        "description": "读取共享服务运行日志（尾部若干行）。",
        "inputSchema": {
            "type": "object",
            "properties": {"tail": {"type": "integer", "description": "行数，默认 80，最大 500"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "set_autostart",
        "description": "开启或关闭开机自动启动（登录 Windows 后自动进入托盘并恢复共享）。",
        "inputSchema": {
            "type": "object",
            "properties": {"enabled": {"type": "boolean", "description": "true 开启 / false 关闭"}},
            "required": ["enabled"],
            "additionalProperties": False,
        },
    },
    {
        "name": "repair_firewall",
        "description": "重建 Windows 防火墙规则：放行 copyparty.exe 与 SMB（TCP 445）入站连接（等同界面「修复防火墙」）。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "restart_mcp",
        "description": "重新检测网卡并重启 MCP 监听（新装了组网工具或换了网络后用；等同界面「重新检测网卡并重启 MCP」）。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "quit_panel",
        "description": (
            "退出面板程序：停止全部共享、卸载全部挂载并结束托盘进程，MCP 也会随之断开。"
            "仅在用户明确要求退出/关闭面板程序时使用；如果只是想停止文件共享，请改用 set_service_enabled(false)。"
        ),
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "list_mounts",
        "description": "列出全部挂载配置：类型、地址、盘符、是否挂载、WinFsp/rclone 环境状态。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "create_mount",
        "description": (
            "新建挂载：把远程目录挂载为本地盘符（像文件管理器一样直接操作）。"
            "类型 webdav / ftp / sftp 走内置 rclone（需要 WinFsp，可用 install_winfsp 安装）；"
            "类型 smb 走 Windows 原生 net use，无需额外驱动。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "type": {"type": "string", "enum": ["webdav", "ftp", "sftp", "smb"], "description": "挂载协议类型"},
                "target": {
                    "type": "string",
                    "description": "webdav/ftp/sftp: URL，如 http://192.168.1.5:3923/Media/；smb: \\\\主机\\共享名",
                },
                "user": {"type": "string", "description": "登录用户名（SMB 可留空使用当前 Windows 账户）"},
                "password": {"type": "string", "description": "登录密码，可留空"},
                "drive": {"type": "string", "description": "盘符字母 D–Z，留空自动分配空闲盘符"},
                "name": {"type": "string", "description": "挂载显示名称（资源管理器卷标），留空自动命名"},
                "enabled": {"type": "boolean", "description": "是否立即挂载（默认 true）"},
            },
            "required": ["type", "target"],
            "additionalProperties": False,
        },
    },
    {
        "name": "update_mount",
        "description": "修改挂载配置（协议类型、地址、账号密码、盘符、名称）；修改时先卸载再按新配置重新挂载。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "挂载 id"},
                "type": {"type": "string", "enum": ["webdav", "ftp", "sftp", "smb"], "description": "挂载协议类型（一般无需修改）"},
                "target": {"type": "string"},
                "user": {"type": "string"},
                "password": {"type": "string"},
                "drive": {"type": "string"},
                "name": {"type": "string"},
                "enabled": {"type": "boolean", "description": "是否（重新）挂载"},
            },
            "required": ["id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "remove_mount",
        "description": "删除挂载配置（若已挂载会先卸载盘符）。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "挂载 id"}},
            "required": ["id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "set_mount_enabled",
        "description": "挂载（true）或卸载（false）一个盘符；配置保留。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "挂载 id"},
                "enabled": {"type": "boolean", "description": "true 挂载 / false 卸载"},
            },
            "required": ["id", "enabled"],
            "additionalProperties": False,
        },
    },
    {
        "name": "install_winfsp",
        "description": "安装 WinFsp 驱动（rclone 挂载 webdav/ftp/sftp 需要；SMB 挂载不需要）。使用安装包内置的 MSI 离线安装。",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
]

_TOOL_NAMES = {t["name"] for t in _TOOLS}


def _client_for(backend: Any) -> "LocalClient":
    return LocalClient(backend)


class LocalClient:
    """In-process client used by the MCP HTTP endpoint."""

    def __init__(self, backend: Any) -> None:
        self.backend = backend

    def status(self) -> dict[str, Any]:
        return self.backend.get_status()

    def logs(self, tail: int) -> dict[str, Any]:
        return self.backend.get_logs(tail=tail)

    def service(self, enabled: bool) -> dict[str, Any]:
        return self.backend.set_service_enabled(enabled)

    def share_enabled(self, share_id: str, enabled: bool) -> dict[str, Any]:
        return self.backend.set_share_enabled(share_id, enabled)

    def config_apply(self, cfg: dict[str, Any]) -> dict[str, Any]:
        return self.backend.apply_config(cfg)

    def network(self, refresh: bool = False) -> dict[str, Any]:
        return self.backend.get_network_payload(force=bool(refresh))

    def autostart(self, enabled: bool) -> dict[str, Any]:
        return self.backend.set_autostart(bool(enabled))

    def firewall_repair(self) -> dict[str, Any]:
        ok, message = self.backend.firewall_repair()
        return {"ok": bool(ok), "message": message}

    def mcp_restart(self) -> dict[str, Any]:
        cb = getattr(self.backend, "mcp_reload_cb", None)
        if cb is None:
            raise UserError("MCP 服务未初始化", "mcp_missing")
        cb()
        time.sleep(0.4)  # allow the reload thread to rebind
        return {"ok": True, "mcp": self.backend.get_status().get("mcp")}

    def quit_panel(self) -> dict[str, Any]:
        threading.Timer(0.5, self.backend.request_quit).start()
        return {"ok": True, "message": "面板即将退出：正在停止共享、卸载挂载并结束进程"}

    def mounts(self) -> dict[str, Any]:
        return self.backend.get_mounts()

    def mount_action(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self.backend.mount_action(payload)


class RemoteClient:
    """Talks to the running panel's local HTTP API (used by the stdio channel)."""

    def __init__(self, port: int, token: str) -> None:
        self.base = f"http://127.0.0.1:{int(port)}"
        self.token = token

    def _call(self, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = json.dumps(payload or {}).encode("utf-8")
        req = urlrequest.Request(
            self.base + path,
            data=body if method == "POST" else None,
            method=method,
            headers={"Content-Type": "application/json", "X-Panel-Token": self.token},
        )
        try:
            with urlrequest.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except urlrequest.HTTPError as exc:
            # 面板 API 用 HTTP 4xx/5xx + {"ok": false, "error": ..., "code": ...} 报错
            try:
                data = json.loads(exc.read().decode("utf-8"))
            except Exception:
                data = None
            if isinstance(data, dict) and data.get("error"):
                raise UserError(str(data.get("error")), str(data.get("code") or "error")) from None
            raise UserError(f"面板接口返回错误（HTTP {exc.code}）", "panel_http_error") from None
        except OSError as exc:
            raise UserError(f"无法连接本机面板：{exc}", "panel_unreachable") from None
        if isinstance(data, dict) and data.get("ok") is False and "error" in data:
            raise UserError(str(data.get("error")), str(data.get("code") or "error"))
        return data

    def status(self) -> dict[str, Any]:
        return self._call("GET", "/api/status")

    def logs(self, tail: int) -> dict[str, Any]:
        return self._call("GET", f"/api/logs?tail={int(tail)}")

    def service(self, enabled: bool) -> dict[str, Any]:
        return self._call("POST", "/api/service", {"action": "start" if enabled else "stop"})["status"]

    def share_enabled(self, share_id: str, enabled: bool) -> dict[str, Any]:
        return self._call("POST", "/api/share-enabled", {"id": share_id, "enabled": enabled})["status"]

    def config_apply(self, cfg: dict[str, Any]) -> dict[str, Any]:
        return self._call("POST", "/api/config", cfg)["status"]

    def network(self, refresh: bool = False) -> dict[str, Any]:
        return self._call("GET", "/api/network?refresh=1" if refresh else "/api/network")

    def autostart(self, enabled: bool) -> dict[str, Any]:
        return self._call("POST", "/api/autostart", {"enabled": bool(enabled)})

    def firewall_repair(self) -> dict[str, Any]:
        return self._call("POST", "/api/firewall/repair", {})

    def mcp_restart(self) -> dict[str, Any]:
        return self._call("POST", "/api/mcp-restart", {})

    def quit_panel(self) -> dict[str, Any]:
        return self._call("POST", "/api/shutdown", {})

    def mounts(self) -> dict[str, Any]:
        return self._call("GET", "/api/mounts")

    def mount_action(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._call("POST", "/api/mounts", payload)


# --------------------------------------------------------------------- tool logic


def _share_summary(sh: dict[str, Any], prot: dict[str, bool]) -> dict[str, Any]:
    methods: list[str] = []
    if sh.get("web") and (prot.get("http") or prot.get("https") or prot.get("webdav") or prot.get("ftp") or prot.get("tftp")):
        methods.append("web")
    if sh.get("smb") and prot.get("smb"):
        methods.append("smb")
    perms = [f"{p}（{_PERM_LABELS.get(p, p)}）" for p in (sh.get("permissions") or [])]
    return {
        "id": sh.get("id"),
        "folder": sh.get("folder"),
        "enabled": bool(sh.get("enabled")),
        "methods": methods,
        "web": bool(sh.get("web")),
        "smb": bool(sh.get("smb")),
        "permissions": perms,
        "smb_name": sh.get("smb_name") or "",
        "smb_anonymous": bool(sh.get("smb_anonymous")),
    }


def _new_share_id(used: set[str]) -> str:
    while True:
        sid = "s" + secrets.token_hex(4)
        if sid not in used:
            return sid


def dispatch_tool(client: LocalClient | RemoteClient, name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Execute one MCP tool call and return a JSON-able result."""
    if name not in _TOOL_NAMES:
        raise UserError(f"未知工具：{name}", "unknown_tool")
    args = args if isinstance(args, dict) else {}

    st = client.status()
    cfg = copy.deepcopy(st.get("config") or {})

    if name == "get_status":
        return st

    if name == "list_connections":
        prot = cfg.get("protocols") or {}
        return {
            "running": st.get("running"),
            "connections": [_share_summary(sh, prot) for sh in (cfg.get("shares") or [])],
        }

    if name == "get_connection_info":
        want = str(args.get("id") or "").strip()
        eps = st.get("endpoints") or []
        if want:
            share = next((sh for sh in (cfg.get("shares") or []) if sh.get("id") == want), None)
            if share is None:
                raise UserError(f"找不到连接：{want}", "share_missing")
            folder = share.get("folder")
            # 只返回该文件夹自己的端点；没有端点（已停用 / 未选方式）时返回空列表，而不是全部端点
            sel = [e for e in eps if e.get("folder") == folder]
            return {
                "running": st.get("running"),
                "connection": _share_summary(share, cfg.get("protocols") or {}),
                "share_info": st.get("share_info") or "",
                "endpoints": sel,
                "qr_texts": [e for e in (st.get("qr_endpoints") or []) if e.get("folder") == folder],
            }
        return {
            "running": st.get("running"),
            "share_info": st.get("share_info") or "",
            "endpoints": eps,
            "qr_texts": st.get("qr_endpoints") or [],
        }

    if name == "set_connection_enabled":
        sid = str(args.get("id") or "").strip()
        if not sid:
            raise UserError("请提供连接 id", "bad_id")
        return client.share_enabled(sid, bool(args.get("enabled")))

    if name == "set_service_enabled":
        return client.service(bool(args.get("enabled")))

    if name == "get_logs":
        tail = args.get("tail")
        try:
            tail = max(1, min(500, int(tail)))
        except (TypeError, ValueError):
            tail = 80
        return client.logs(tail)

    if name == "get_network":
        return client.network(bool(args.get("refresh")))

    if name == "set_autostart":
        if "enabled" not in args or args.get("enabled") is None:
            raise UserError("请提供 enabled（true 开启 / false 关闭）", "bad_request")
        return client.autostart(bool(args["enabled"]))

    if name == "repair_firewall":
        return client.firewall_repair()

    if name == "restart_mcp":
        return client.mcp_restart()

    if name == "quit_panel":
        return client.quit_panel()

    # ---- mount tools
    if name == "list_mounts":
        return client.mounts()

    if name == "create_mount":
        return client.mount_action({"action": "create", **args})

    if name == "update_mount":
        return client.mount_action({"action": "update", **args})

    if name == "remove_mount":
        return client.mount_action({"action": "remove", **args})

    if name == "set_mount_enabled":
        return client.mount_action({"action": "set_enabled", **args})

    if name == "install_winfsp":
        return client.mount_action({"action": "install_winfsp"})

    # ---- config-mutating tools: read full config, mutate shares, re-apply
    shares: list[dict[str, Any]] = cfg.get("shares") or []

    if name == "add_connection":
        folder = str(args.get("folder") or "").strip()
        if not folder:
            raise UserError("请提供要共享的文件夹路径 folder", "folder_empty")
        fkey = folder.replace("/", "\\").rstrip("\\").lower()
        for sh in shares:
            if str(sh.get("folder") or "").replace("/", "\\").rstrip("\\").lower() == fkey:
                raise UserError(f"该文件夹已在共享列表中：{folder}", "folder_duplicate")
        perms = _resolve_perms(args, default=["r", "w"])
        sid = _new_share_id({str(sh.get("id")) for sh in shares})
        shares.append(
            {
                "id": sid,
                "folder": folder,
                "enabled": bool(args.get("enabled", True)),
                "permissions": [str(p) for p in perms],
                "web": bool(args.get("web", True)),
                "smb": bool(args.get("smb", False)),
                "smb_name": str(args.get("smb_name") or ""),
                "smb_anonymous": bool(args.get("smb_anonymous", False)),
            }
        )
        cfg["shares"] = shares
        new_status = client.config_apply(cfg)
        return {"ok": True, "id": sid, "status": new_status}

    if name == "update_connection":
        sid = str(args.get("id") or "").strip()
        target = next((sh for sh in shares if str(sh.get("id")) == sid), None)
        if target is None:
            raise UserError(f"找不到连接：{sid}", "share_missing")
        if "folder" in args and str(args.get("folder") or "").strip():
            target["folder"] = str(args["folder"]).strip()
        if "permissions" in args or "preset" in args:
            perms = _resolve_perms(args)
            if perms is None:
                raise UserError("permissions / preset 不能为空", "bad_permissions")
            target["permissions"] = perms
        for key in ("web", "smb", "smb_anonymous", "enabled"):
            if key in args:
                target[key] = bool(args[key])
        if "smb_name" in args:
            target["smb_name"] = str(args.get("smb_name") or "")
        cfg["shares"] = shares
        new_status = client.config_apply(cfg)
        return {"ok": True, "id": sid, "status": new_status}

    if name == "remove_connection":
        sid = str(args.get("id") or "").strip()
        rest = [sh for sh in shares if str(sh.get("id")) != sid]
        if len(rest) == len(shares):
            raise UserError(f"找不到连接：{sid}", "share_missing")
        cfg["shares"] = rest
        new_status = client.config_apply(cfg)
        return {"ok": True, "id": sid, "status": new_status}

    if name == "update_settings":
        for key in ("mode", "bind_ip", "bind_ip_overlay", "password", "ftp_user", "ftp_password"):
            if key in args and args[key] is not None:
                cfg[key] = args[key]
        if "protocols" in args and isinstance(args["protocols"], dict):
            prot = cfg.get("protocols") or {}
            for k, v in args["protocols"].items():
                if k in prot:
                    prot[k] = bool(v)
            cfg["protocols"] = prot
        if "ports" in args and isinstance(args["ports"], dict):
            ports = cfg.get("ports") or {}
            for k, v in args["ports"].items():
                if k in ports:
                    try:
                        ports[k] = int(v)
                    except (TypeError, ValueError):
                        raise UserError(f"端口必须是数字：{k}", "bad_ports") from None
            cfg["ports"] = ports
        if "share_enabled" in args:
            cfg["share_enabled"] = bool(args["share_enabled"])
        if "mcp" in args and isinstance(args["mcp"], dict):
            mcp = copy.deepcopy(cfg.get("mcp") or {})
            for k in ("enabled", "allow_lan", "allow_overlay"):
                if k in args["mcp"]:
                    mcp[k] = bool(args["mcp"][k])
            cfg["mcp"] = mcp
        new_status = client.config_apply(cfg)
        return {"ok": True, "status": new_status}

    raise UserError(f"工具未实现：{name}", "unimplemented")


# ------------------------------------------------------------------ JSON-RPC layer


def handle_message(client: Any, msg: Any) -> dict[str, Any] | None:
    """Handle one JSON-RPC message; returns the response dict or None for notifications."""
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "不是合法的 JSON-RPC 2.0 消息"}}
    method = str(msg.get("method") or "")
    rid = msg.get("id")
    is_notification = "id" not in msg

    if method.startswith("notifications/"):
        return None

    def ok(result: Any) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": rid, "result": result}

    def err(code: int, message: str) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}

    try:
        if method == "initialize":
            params = msg.get("params") or {}
            asked = str(params.get("protocolVersion") or "").strip()
            proto = asked if asked in MCP_SUPPORTED_VERSIONS else MCP_PROTOCOL_VERSION
            return ok(
                {
                    "protocolVersion": proto,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": APP_NAME, "version": APP_VERSION},
                    "instructions": (
                        "CopyParty 面板 MCP：可用工具管理文件共享服务——查询状态与网卡、增删改查共享连接"
                        "（文件夹 / 方式 / 权限与预设 / SMB / 匿名）、启停服务与单个连接、修改协议端口账号密码与 MCP 访问范围、"
                        "读取日志、开关开机自启、修复防火墙、重启 MCP，以及创建 / 启停 / 删除盘符挂载（WebDAV / FTP / SFTP / SMB）与安装 WinFsp；"
                        "quit_panel 会退出整个面板进程，仅在用户明确要求时使用。"
                    ),
                }
            )
        if method == "ping":
            return ok({})
        if method == "tools/list":
            return ok({"tools": _TOOLS})
        if method == "prompts/list":
            return ok({"prompts": []})
        if method == "resources/list":
            return ok({"resources": []})
        if method == "tools/call":
            params = msg.get("params") or {}
            name = str(params.get("name") or "")
            args = params.get("arguments") or {}
            try:
                result = dispatch_tool(client, name, args if isinstance(args, dict) else {})
                text = json.dumps(result, ensure_ascii=False, indent=2)
                return ok({"content": [{"type": "text", "text": text}], "structuredContent": result, "isError": False})
            except UserError as exc:
                return ok({"content": [{"type": "text", "text": f"错误：{exc.message}"}], "isError": True})
            except Exception as exc:  # noqa: BLE001
                LOG.exception("MCP tool %s failed", name)
                return ok({"content": [{"type": "text", "text": f"工具执行失败：{exc}"}], "isError": True})
        return err(-32601, f"未知方法：{method}")
    except Exception as exc:  # noqa: BLE001
        LOG.exception("MCP message handling failed")
        return err(-32603, f"内部错误：{exc}")


# ------------------------------------------------------------------- HTTP server


class MCPServer:
    """Token-authenticated MCP HTTP endpoint bound to loopback + adapter IPs."""

    def __init__(self, backend: Any, client_factory: Callable[[Any], Any] | None = None) -> None:
        self.backend = backend
        self.client_factory = client_factory or _client_for
        self.servers: list[ThreadingHTTPServer] = []
        self.lock = threading.RLock()
        self.info: dict[str, Any] = {"enabled": False, "port": 0, "urls": [], "skipped": []}

    # -- lifecycle

    def start(self) -> None:
        with self.lock:
            self.stop()
            mcp_cfg = (self.backend.config.get("mcp") or {}) if getattr(self.backend, "config", None) else {}
            if mcp_cfg is None or not mcp_cfg.get("enabled", True):
                self.info = {"enabled": False, "port": 0, "urls": [], "skipped": []}
                return
            allow_lan = bool(mcp_cfg.get("allow_lan", True))
            allow_overlay = bool(mcp_cfg.get("allow_overlay", True))
            binds = [("127.0.0.1", "本机")]
            try:
                from app import network

                net = network.get_network()
                if allow_lan:
                    for a in network.adapters_of_kind(net, "lan"):
                        if ":" in str(a.get("ip") or ""):
                            continue
                        binds.append((a["ip"], a.get("tag") or "局域网"))
                if allow_overlay:
                    for a in network.adapters_of_kind(net, "overlay"):
                        if ":" in str(a.get("ip") or ""):
                            continue
                        binds.append((a["ip"], a.get("tag") or "组网"))
            except Exception:
                LOG.exception("MCP adapter discovery failed; loopback only")

            port = 0
            skipped: list[str] = []
            servers: list[ThreadingHTTPServer] = []
            last_exc: Exception | None = None
            for cand in MCP_PORT_RANGE:
                try:
                    servers = [MCPServerHTTP(("127.0.0.1", cand), self)]
                    port = cand
                    break
                except OSError as exc:
                    last_exc = exc
            if not servers:
                LOG.error("MCP: no free port in range: %s", last_exc)
                self.info = {"enabled": False, "port": 0, "urls": [], "skipped": ["无可用端口"]}
                return
            for ip, tag in binds[1:]:
                try:
                    servers.append(MCPServerHTTP((ip, port), self))
                except OSError:
                    skipped.append(f"{ip}（{tag}）端口占用")
            for s in servers:
                threading.Thread(target=s.serve_forever, name="mcp-http", daemon=True).start()
            self.servers = servers
            urls = []
            for ip, _tag in binds:
                host = f"[{ip}]" if ":" in ip else ip
                urls.append(f"http://{host}:{port}/mcp")
            self.info = {
                "enabled": True,
                "port": port,
                "urls": urls,
                "skipped": skipped,
                "allow_lan": allow_lan,
                "allow_overlay": allow_overlay,
            }
            LOG.info("MCP server listening on %s", urls)

    def stop(self) -> None:
        servers, self.servers = self.servers, []
        for s in servers:
            try:
                s.shutdown()
                s.server_close()
            except Exception:
                LOG.debug("MCP server shutdown failed", exc_info=True)

    def describe(self) -> dict[str, Any]:
        with self.lock:
            return copy.deepcopy(self.info)


class MCPServerHTTP(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, addr: tuple[str, int], mcp: MCPServer) -> None:
        self.mcp = mcp
        super().__init__(addr, MCPHandler)


class MCPHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CopyPartyPanel-MCP"
    sys_version = ""

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    @property
    def mcp(self) -> MCPServer:
        return self.server.mcp  # type: ignore[attr-defined]

    def _send_json(self, status: int, obj: dict[str, Any]) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _token_ok(self) -> bool:
        auth = (self.headers.get("Authorization") or "").strip()
        token = ""
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
        token = token or (self.headers.get("X-Panel-Token") or "")
        import hmac as _hmac

        return bool(token) and _hmac.compare_digest(token, self.mcp.backend.token)

    def do_GET(self) -> None:  # noqa: N802
        if url_path(self.path) != "/mcp":
            self._send_json(404, {"error": "not found"})
            return
        if not self._token_ok():
            self._send_json(401, {"error": "MCP 令牌无效：请在 Authorization: Bearer <token> 中携带面板令牌"})
            return
        self._send_json(200, {"server": APP_NAME, "version": APP_VERSION, "transport": "streamable-http", "endpoint": "/mcp"})

    def do_POST(self) -> None:  # noqa: N802
        if url_path(self.path) != "/mcp":
            self._send_json(404, {"error": "not found"})
            return
        if not self._token_ok():
            self._send_json(401, {"error": "MCP 令牌无效：请在 Authorization: Bearer <token> 中携带面板令牌"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > MAX_BODY:
            self._send_json(413, {"error": "请求内容过大"})
            return
        raw = self.rfile.read(length) if length else b""
        try:
            msg = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            self._send_json(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON 解析失败"}})
            return
        if isinstance(msg, list):
            responses = [handle_message(self.mcp.client_factory(self.mcp.backend), m) for m in msg]
            responses = [r for r in responses if r is not None]
            if not responses:
                self.send_response(202)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self._send_json(200, responses if len(responses) > 1 else responses[0])
            return
        resp = handle_message(self.mcp.client_factory(self.mcp.backend), msg)
        if resp is None:
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self._send_json(200, resp)


def url_path(path: str) -> str:
    from urllib.parse import urlsplit

    return urlsplit(path).path


# ---------------------------------------------------------------------- stdio


def run_stdio(port: int, token: str) -> int:
    """Run the MCP stdio channel: JSON-RPC over stdin/stdout, proxying to the panel."""
    client = RemoteClient(port, token)
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            sys.stdout.write(
                json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "JSON 解析失败"}}) + "\n"
            )
            sys.stdout.flush()
            continue
        if isinstance(msg, list):
            responses = [handle_message(client, m) for m in msg]
            responses = [r for r in responses if r is not None]
            if responses:
                sys.stdout.write(json.dumps(responses[0] if len(responses) == 1 else responses, ensure_ascii=False) + "\n")
                sys.stdout.flush()
            continue
        resp = handle_message(client, msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0
