"""Application entry point: tray icon, local panel server and lifecycle."""
from __future__ import annotations

import argparse
import json
import logging
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

from app import APP_NAME, APP_VERSION
from app.api import PanelServer
from app.backend import Backend, UserError, ensure_default_folder
from app.mcp import MCPServer
from app.utils import (
    PANEL_PORT_RANGE,
    atomic_write_json,
    data_dir,
    panel_log_path,
    read_json,
    resource_root,
    runtime_path,
    setup_logging,
)
from app.winutil import (
    IS_WINDOWS,
    SingleInstance,
    copy_text,
    get_autostart,
    is_admin,
    open_folder,
    open_url,
    relaunch_as_admin,
    set_autostart,
)

LOG = logging.getLogger("app.main")


# --------------------------------------------------------------------- helpers


def _post_local(url: str, payload: dict, token: str, timeout: float = 3.0) -> dict | None:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"Content-Type": "application/json", "X-Panel-Token": token},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _wait_healthz(panel_url: str, timeout: float = 4.0) -> bool:
    deadline = time.monotonic() + timeout
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.monotonic() < deadline:
        try:
            with opener.open(panel_url + "healthz", timeout=0.6) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.1)
    return False


def notify_existing_show() -> None:
    """A second manual launch: ask the running instance to open its dashboard."""
    rt = None
    for _ in range(8):
        rt = read_json(runtime_path(), None)
        if isinstance(rt, dict) and rt.get("panel_url") and rt.get("token"):
            break
        time.sleep(0.25)
    if not isinstance(rt, dict):
        return
    _post_local(str(rt["panel_url"]) + "api/instance/show", {}, str(rt["token"]), timeout=4.0)


def shutdown_existing(wait: bool = True) -> int:
    rt = read_json(runtime_path(), None)
    if not isinstance(rt, dict) or not rt.get("panel_url") or not rt.get("token"):
        return 0
    url = str(rt["panel_url"])
    res = _post_local(url + "api/shutdown", {}, str(rt["token"]), timeout=4.0)
    if not wait or res is None:
        return 0 if res is not None else 1
    try:
        parsed = urlparse(url)
        host = parsed.hostname or "127.0.0.1"
        port = int(parsed.port or 0)
    except Exception:
        host, port = "127.0.0.1", 0
    deadline = time.monotonic() + 20.0
    while time.monotonic() < deadline:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(0.25)
        try:
            s.connect((host, port))
            time.sleep(0.2)
        except OSError:
            return 0
        finally:
            s.close()
    return 0


def _pick_free_panel_server(backend: Backend) -> PanelServer:
    last_exc: Exception | None = None
    for port in PANEL_PORT_RANGE:
        try:
            return PanelServer(("127.0.0.1", port), backend)
        except OSError as exc:
            last_exc = exc
    try:
        return PanelServer(("127.0.0.1", 0), backend)
    except OSError:
        raise last_exc or RuntimeError("无法绑定本地管理端口")


def _load_tray_image(name: str):
    from PIL import Image

    path = resource_root() / "assets" / f"{name}.png"
    with Image.open(path) as im:
        return im.convert("RGBA").copy()


def _state_word(state: str) -> str:
    return {
        "running": "运行中",
        "starting": "启动中",
        "stopped": "已停止",
        "error": "需要处理",
    }.get(state, state)


# ----------------------------------------------------------------------- main


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--autostart", action="store_true")
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--shutdown", action="store_true")
    parser.add_argument("--wait", action="store_true")
    parser.add_argument("--version", action="store_true")
    parser.add_argument("--no-elevate", action="store_true")
    parser.add_argument("--cleanup", action="store_true")
    parser.add_argument("--mcp", action="store_true", help="run the MCP stdio channel (JSON-RPC over stdin/stdout)")
    parser.add_argument("--ui-window", action="store_true", help="run the embedded WebView2 panel window")
    parser.add_argument("--ui-url", default="", help="panel URL for --ui-window")
    args, _unknown = parser.parse_known_args(argv)
    raw_args = list(sys.argv[1:] if argv is None else argv)

    if args.version:
        try:
            sys.stdout.write(f"{APP_NAME} {APP_VERSION}\n")
        except Exception:
            pass
        return 0
    if args.shutdown:
        return shutdown_existing(wait=args.wait)
    if args.cleanup:
        # Used by the uninstaller: remove the SMB share and roll the anonymous-access
        # system policy back to its original values even if the tray was force-killed.
        try:
            setup_logging()
            from app.winutil import remove_smb_share

            ok, msg = remove_smb_share()
            LOG.info("cleanup smb share: ok=%s msg=%s", ok, msg)
        except Exception:
            LOG.exception("cleanup smb share failed")
        return 0

    if args.mcp:
        # MCP stdio channel: talks to the running tray instance over its local HTTP API.
        # Runs before the elevation check on purpose — it needs no admin rights.
        try:
            setup_logging()
            rt = read_json(runtime_path(), None) or {}
            port = int(rt.get("port") or 0)
            token = str(rt.get("token") or "")
            if not port or not token:
                sys.stderr.write("CopyParty 面板未在运行：请先启动面板（任务栏托盘图标），再使用 --mcp。\n")
                return 2
            from app.mcp import run_stdio

            return run_stdio(port, token)
        except SystemExit:
            raise
        except Exception:
            LOG.exception("mcp stdio failed")
            return 1

    if args.ui_window:
        # 内嵌面板窗口子进程（WebView2）：由托盘主进程拉起，不需要管理员权限
        try:
            setup_logging(rotate=False)
            from app.ui_window import run_window

            return run_window(args.ui_url)
        except Exception:
            LOG.exception("embedded panel window crashed")
            return 1

    # SMB sharing and firewall rules require elevation: request administrator by default.
    if IS_WINDOWS and not args.no_elevate and not is_admin():
        if relaunch_as_admin(raw_args):
            return 0
        _fatal_box(
            "CopyParty 面板默认需要管理员权限，才能自动配置 SMB 共享与 Windows 防火墙。\n"
            "请在用户账户控制（UAC）提示中选择“是”后重试，或右键程序选择“以管理员身份运行”。"
        )
        return 1

    setup_logging()
    LOG.info("starting %s %s (autostart=%s no_open=%s frozen=%s)", APP_NAME, APP_VERSION, args.autostart, args.no_open, getattr(sys, "frozen", False))

    instance = SingleInstance(str(data_dir()))
    if not instance.acquire():
        LOG.info("another instance is already running")
        if not args.autostart:
            notify_existing_show()
        return 0

    icon = None
    server: PanelServer | None = None
    backend: Backend | None = None
    panel_url = ""
    try:
        backend = Backend()
        try:
            server = _pick_free_panel_server(backend)
        except Exception as exc:
            LOG.exception("failed to bind panel server")
            _fatal_box(f"无法启动本地管理界面：{exc}")
            return 1
        port = int(server.server_address[1])
        panel_url = f"http://127.0.0.1:{port}/"
        backend.server_port = port
        backend.panel_url = panel_url
        threading.Thread(target=server.serve_forever, name="panel-http", daemon=True).start()
        atomic_write_json(
            runtime_path(),
            {
                "pid": os.getpid(),
                "port": port,
                "panel_url": panel_url,
                "token": backend.token,
                "started_at": time.time(),
            },
        )
        LOG.info("panel server listening on %s", panel_url)

        # MCP HTTP endpoint: loopback + LAN / overlay adapters (per config).
        mcp_server = MCPServer(backend)
        backend.mcp_server = mcp_server

        def _mcp_reload() -> None:
            mcp_server.start()
            info = mcp_server.describe()
            if info.get("enabled") and info.get("port"):
                from app.winutil import ensure_mcp_firewall

                ok, msg = ensure_mcp_firewall(int(info["port"]))
                LOG.info("mcp firewall: ok=%s msg=%s", ok, msg)

        def _mcp_reload_safe() -> None:
            threading.Thread(target=_mcp_reload, daemon=True, name="mcp-reload").start()

        backend.mcp_reload_cb = _mcp_reload_safe
        if (backend.config.get("mcp") or {}).get("enabled", True):
            try:
                _mcp_reload()
            except Exception:
                LOG.exception("MCP server initial start failed")

        threading.Thread(target=backend.mounts.mount_all_enabled, name="mount-autostart", daemon=True).start()

        icon = _build_tray(backend, panel_url)
        images = {
            "running": _load_tray_image("tray_on"),
            "starting": _load_tray_image("tray_starting"),
            "stopped": _load_tray_image("tray_off"),
            "error": _load_tray_image("tray_err"),
        }
        last_icon_state = {"state": None}

        def refresh_tray() -> None:
            try:
                st = backend.state
                img = images.get(st, images["stopped"])
                if last_icon_state["state"] != st:
                    last_icon_state["state"] = st
                    icon.icon = img
                icon.title = f"{APP_NAME} - {_state_word(st)}"[:120]
                icon.update_menu()
            except Exception:
                LOG.debug("tray refresh failed", exc_info=True)

        backend.set_notifier(refresh_tray)

        def quit_app() -> None:
            threading.Thread(target=icon.stop, name="tray-stop", daemon=True).start()

        backend.set_quit_callback(quit_app)

        def set_tray_visible() -> None:
            try:
                icon.visible = True
            except Exception:
                LOG.exception("failed to show tray icon")
            refresh_tray()

        def setup(_icon=None) -> None:
            # pystray passes the icon as the first positional argument.
            set_tray_visible()

        def initial_start() -> None:
            if backend.state == "stopped" and backend.config.get("share_enabled"):
                try:
                    backend.set_service_enabled(True)
                except UserError as exc:
                    backend._set_error_notice(exc.message)
                except Exception as exc:
                    LOG.exception("initial share start failed")
                    backend._set_error_notice(f"启动共享失败：{exc}")
            refresh_tray()

        # Start the share independently of the tray, so a tray problem never blocks sharing.
        threading.Thread(target=initial_start, name="initial-start", daemon=True).start()

        def open_ui_when_ready() -> None:
            if _wait_healthz(panel_url, timeout=5.0):
                backend.open_dashboard()

        if not args.autostart and not args.no_open:
            threading.Timer(0.35, open_ui_when_ready).start()

        icon.run(setup=setup)
        LOG.info("tray loop exited")
        return 0
    except Exception:
        LOG.exception("fatal error in main loop")
        return 1
    finally:
        if backend is not None:
            if backend.mcp_server is not None:
                try:
                    backend.mcp_server.stop()
                except Exception:
                    LOG.exception("mcp server stop failed")
            try:
                # 关闭由本程序打开的管理面板窗口（--app 浏览器窗口），普通浏览器标签不受影响
                from app.winutil import close_dashboard

                close_dashboard()
            except Exception:
                LOG.exception("close dashboard window failed")
            try:
                backend.shutdown()
            except Exception:
                LOG.exception("backend shutdown failed")
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
        rt = read_json(runtime_path(), None)
        if isinstance(rt, dict) and backend is not None and rt.get("token") == backend.token:
            try:
                os.unlink(runtime_path())
            except OSError:
                pass
        instance.release()
        LOG.info("process exiting")


def _fatal_box(message: str) -> None:
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, APP_NAME, 0x10)
    except Exception:
        pass


def _build_tray(backend: Backend, panel_url: str):
    import pystray
    from PIL import Image

    def _base_icon():
        with Image.open(resource_root() / "assets" / "tray_off.png") as im:
            return im.convert("RGBA").copy()

    def open_panel() -> None:
        try:
            backend.open_dashboard()
        except Exception:
            LOG.exception("open panel failed")

    def open_share() -> None:
        try:
            backend.open_target("share")
        except UserError as exc:
            _balloon(backend, "无法打开共享页面", exc.message)
        except Exception:
            LOG.exception("open share failed")

    def copy_link() -> None:
        ep = backend.copy_primary_link()
        if ep:
            _balloon(backend, "访问链接已复制", ep["url"])

    def toggle_share() -> None:
        backend.toggle_service_async()

    def toggle_autostart() -> None:
        def worker() -> None:
            try:
                set_autostart(not get_autostart())
                _balloon(
                    backend,
                    "开机自启已" + ("开启" if get_autostart() else "关闭"),
                    "登录 Windows 后会自动在系统托盘运行 CopyParty 面板",
                )
            except Exception as exc:
                LOG.exception("toggle autostart failed")
                _balloon(backend, "设置开机自启失败", str(exc))

        threading.Thread(target=worker, daemon=True).start()

    def open_share_folder() -> None:
        folder = backend.config.get("folder") or ""
        if folder and os.path.isdir(folder):
            open_folder(folder)

    def open_data_folder() -> None:
        open_folder(data_dir())

    def quit_panel() -> None:
        backend.request_quit()

    def toggle_label(item) -> str:
        st = backend.state
        if st in ("running", "starting"):
            return "停止共享"
        if st == "error" and backend.config.get("share_enabled"):
            return "重新启动共享"
        return "启动共享"

    def toggle_enabled(item) -> bool:
        return backend.state in ("running", "starting", "error")

    menu = pystray.Menu(
        pystray.MenuItem("打开管理面板", lambda: open_panel(), default=True),
        pystray.MenuItem("打开共享页面", lambda: open_share(), enabled=lambda item: backend.state == "running"),
        pystray.MenuItem("复制访问链接", lambda: copy_link(), enabled=lambda item: backend.state == "running"),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem(toggle_label, lambda: toggle_share(), enabled=toggle_enabled),
        pystray.MenuItem("开机自动启动", lambda: toggle_autostart(), checked=lambda item: get_autostart()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("打开共享文件夹", lambda: open_share_folder()),
        pystray.MenuItem("打开数据目录", lambda: open_data_folder()),
        pystray.MenuItem("关于 CopyParty 面板", lambda: _about(backend)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("退出 CopyParty 面板", lambda: quit_panel()),
    )
    icon = pystray.Icon("copyparty-panel", _base_icon(), APP_NAME, menu)
    backend._tray_icon_ref = icon  # type: ignore[attr-defined]
    return icon


def _balloon(backend: Backend, title: str, message: str) -> None:
    # pystray exposes notify on the icon instance; store it on backend for callbacks.
    icon = getattr(backend, "_tray_icon_ref", None)
    if icon is None:
        return
    try:
        icon.notify(message, title)
    except Exception:
        pass


def _about(backend: Backend) -> None:
    try:
        backend.open_target("upstream")
    except Exception:
        pass


if __name__ == "__main__":
    raise SystemExit(main())
