"""Local management HTTP API + static frontend server (127.0.0.1 only)."""
from __future__ import annotations

import hmac
import json
import logging
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from app import APP_NAME, APP_VERSION
from app.backend import Backend, UserError
from app.utils import resource_root

LOG = logging.getLogger(__name__)

MAX_BODY = 128 * 1024
CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; "
    "form-action 'none'; frame-ancestors 'none'"
)

_STATIC: dict[str, tuple[str, str]] = {
    "/app.css": ("web/app.css", "text/css; charset=utf-8"),
    "/app.js": ("web/app.js", "text/javascript; charset=utf-8"),
    "/vendor/qrcode.js": ("web/vendor/qrcode.js", "text/javascript; charset=utf-8"),
    "/vendor/qrcode_UTF8.js": ("web/vendor/qrcode_UTF8.js", "text/javascript; charset=utf-8"),
    "/favicon.ico": ("assets/app.ico", "image/x-icon"),
    "/logo.svg": ("assets/logo.svg", "image/svg+xml"),
    "/assets/app.png": ("assets/app.png", "image/png"),
}


class PanelServer(ThreadingHTTPServer):
    allow_reuse_address = False  # on Windows SO_REUSEADDR would allow double binds
    allow_reuse_port = False
    daemon_threads = True

    def __init__(self, addr: tuple[str, int], backend: Backend) -> None:
        self.backend = backend
        super().__init__(addr, PanelHandler)


class PanelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CopyPartyPanel"
    sys_version = ""

    # ------------------------------------------------------------- utilities

    @property
    def backend(self) -> Backend:
        return self.server.backend  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _port(self) -> int:
        return int(self.server.server_address[1])

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        p = self._port()
        return host in {f"127.0.0.1:{p}", f"localhost:{p}", f"[::1]:{p}"}

    def _origin_ok(self) -> bool:
        origin = (self.headers.get("Origin") or "").strip().lower()
        if not origin:
            return True
        p = self._port()
        return origin in {f"http://127.0.0.1:{p}", f"http://localhost:{p}"}

    def _token_ok(self) -> bool:
        token = self.headers.get("X-Panel-Token") or ""
        return bool(token) and hmac.compare_digest(token, self.backend.token)

    def _send(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
        csp: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        if csp:
            self.send_header("Content-Security-Policy", CSP)
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _json(self, status: int, obj: dict[str, Any]) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8")

    def _error(self, status: int, message: str, code: str = "error") -> None:
        self._json(status, {"ok": False, "error": message, "code": code})

    def _read_json(self) -> dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise UserError("请求格式不正确", "bad_request") from None
        if length < 0 or length > MAX_BODY:
            raise UserError("请求内容过大", "too_large")
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if length and ctype != "application/json":
            raise UserError("请求必须使用 application/json", "bad_content_type")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise UserError("请求内容不是合法的 JSON", "bad_json") from None
        if not isinstance(data, dict):
            raise UserError("请求内容必须是 JSON 对象", "bad_json")
        return data

    # ------------------------------------------------------------------ verbs

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def _handle(self, method: str) -> None:
        try:
            if not self._host_ok():
                self._error(403, "只允许通过本机回环地址访问管理面板", "bad_host")
                return
            split = urlsplit(self.path)
            path = split.path
            qs = parse_qs(split.query)

            if path == "/healthz":
                self._json(200, {"ok": True, "app": "copyparty-panel"})
                return
            if path in ("/", "/index.html", "/index.htm"):
                self._serve_index()
                return
            if path in _STATIC:
                self._serve_static(path)
                return
            if path.startswith("/api/"):
                if not self._token_ok():
                    self._error(401, "面板令牌无效，请刷新管理页面", "bad_token")
                    return
                if method == "POST":
                    if not self._origin_ok():
                        self._error(403, "跨站请求已拒绝", "bad_origin")
                        return
                    self._handle_post(path, qs)
                else:
                    self._handle_get(path, qs)
                return
            self._error(404, "未找到该页面", "not_found")
        except UserError as exc:
            self._error(400, exc.message, exc.code)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            LOG.exception("API request failed: %s %s", method, self.path)
            try:
                self._error(500, "面板内部错误，请查看 panel.log", "internal")
            except Exception:
                pass

    # ---------------------------------------------------------------- serving

    def _serve_index(self) -> None:
        index = resource_root() / "web" / "index.html"
        try:
            html = index.read_bytes()
        except OSError:
            self._error(500, "前端页面文件缺失，请重新安装", "ui_missing")
            return
        html = (
            html.replace(b"__PANEL_TOKEN__", self.backend.token.encode("ascii"))
            .replace(b"__APP_VERSION__", APP_VERSION.encode("utf-8"))
            .replace(b"__APP_NAME__", APP_NAME.encode("utf-8"))
        )
        self._send(200, html, "text/html; charset=utf-8", csp=True)

    def _serve_static(self, path: str) -> None:
        rel, ctype = _STATIC[path]
        target = resource_root() / rel
        try:
            data = target.read_bytes()
        except OSError:
            self._error(404, "静态资源不存在", "not_found")
            return
        self._send(200, data, ctype)

    # -------------------------------------------------------------------- API

    def _handle_get(self, path: str, qs: dict[str, list[str]]) -> None:
        b = self.backend
        if path == "/api/status":
            self._json(200, b.get_status())
        elif path == "/api/network":
            force = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
            self._json(200, b.get_network_payload(force=force))
        elif path == "/api/mounts":
            self._json(200, b.get_mounts())
        elif path == "/api/logs":
            tail = (qs.get("tail") or ["250"])[0]
            self._json(200, b.get_logs(tail=tail))
        elif path == "/api/ping":
            self._json(200, {"ok": True, "pong": True})
        else:
            self._error(404, "接口不存在", "not_found")

    def _handle_post(self, path: str, qs: dict[str, list[str]]) -> None:
        b = self.backend
        if path == "/api/config":
            data = self._read_json()
            self._json(200, {"ok": True, "status": b.apply_config(data)})
        elif path == "/api/service":
            data = self._read_json()
            action = data.get("action")
            if action not in ("start", "stop"):
                raise UserError("action 只能是 start 或 stop", "bad_action")
            self._json(200, {"ok": True, "status": b.set_service_enabled(action == "start")})
        elif path == "/api/share-enabled":
            data = self._read_json()
            self._json(200, {"ok": True, "status": b.set_share_enabled(data.get("id"), data.get("enabled"))})
        elif path == "/api/mounts":
            data = self._read_json()
            self._json(200, b.mount_action(data))
        elif path == "/api/mcp-restart":
            self._read_json()
            if b.mcp_reload_cb is None:
                raise UserError("MCP 服务未初始化", "mcp_missing")
            b.mcp_reload_cb()
            import time as _time

            _time.sleep(0.4)  # allow the reload thread to rebind
            self._json(200, {"ok": True, "mcp": b.get_status().get("mcp")})
        elif path == "/api/autostart":
            data = self._read_json()
            self._json(200, b.set_autostart(data.get("enabled")))
        elif path == "/api/folder-pick":
            data = self._read_json()
            chosen = b.pick_folder(str(data.get("initial") or ""))
            self._json(200, {"ok": True, "path": chosen})
        elif path == "/api/open":
            data = self._read_json()
            b.open_target(str(data.get("target") or ""))
            self._json(200, {"ok": True})
        elif path == "/api/firewall/repair":
            self._read_json()
            ok, message = b.firewall_repair()
            self._json(200, {"ok": ok, "message": message})
        elif path == "/api/copy-link":
            data = self._read_json()
            from app.winutil import copy_text

            text = data.get("text")
            if isinstance(text, str) and text:
                if len(text) > 60000:
                    text = text[:60000]
                if not copy_text(text):
                    raise UserError("无法写入系统剪贴板", "copy_failed")
                self._json(200, {"ok": True, "copied": len(text)})
                return
            ep = b.primary_endpoint()
            if not ep:
                raise UserError("共享尚未启动，没有可复制的链接", "not_running")
            if not copy_text(ep["url"]):
                raise UserError("无法写入系统剪贴板", "copy_failed")
            self._json(200, {"ok": True, "url": ep["url"]})
        elif path == "/api/instance/show":
            self._read_json()
            b.open_dashboard()
            self._json(200, {"ok": True})
        elif path == "/api/shutdown":
            self._read_json()
            self._json(200, {"ok": True})
            try:
                self.wfile.flush()
            except Exception:
                pass
            threading.Timer(0.35, b.request_quit).start()
        else:
            self._error(404, "接口不存在", "not_found")
