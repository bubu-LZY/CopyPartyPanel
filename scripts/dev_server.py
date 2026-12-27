"""开发用：只启动管理面板与后端（不创建托盘图标），用于调试前端界面。

用法：py -3.11 scripts/dev_server.py [--start] [--port 39230]
数据目录可用环境变量 CPP_PANEL_DATA 指定，避免污染真实 %APPDATA%\\CopyPartyPanel。
"""
from __future__ import annotations

import argparse
import os
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.api import PanelServer  # noqa: E402
from app.backend import Backend, UserError  # noqa: E402
from app.utils import setup_logging  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", action="store_true", help="启动后立即开启共享")
    ap.add_argument("--port", type=int, default=39230)
    ap.add_argument("--data", default="", help="数据目录（等价于 CPP_PANEL_DATA）")
    args = ap.parse_args()

    if args.data:
        os.environ["CPP_PANEL_DATA"] = args.data
    if not os.environ.get("COPYPARTY_EXE"):
        exe = ROOT / "vendor" / "copyparty.exe"
        if exe.exists():
            os.environ["COPYPARTY_EXE"] = str(exe)

    setup_logging()
    backend = Backend()
    server = PanelServer(("127.0.0.1", args.port), backend)
    port = int(server.server_address[1])
    backend.server_port = port
    backend.panel_url = f"http://127.0.0.1:{port}/"
    threading.Thread(target=server.serve_forever, name="panel-http", daemon=True).start()
    print(f"PANEL_URL={backend.panel_url}", flush=True)
    print(f"PANEL_TOKEN={backend.token}", flush=True)
    print(f"DATA_DIR={backend.data_dir}", flush=True)

    # 与正式入口一致：按配置启动 MCP 端点（开发调试时也能联调 MCP / 复制 MCP JSON）
    from app.mcp import MCPServer

    mcp_server = MCPServer(backend)
    backend.mcp_server = mcp_server
    if (backend.config.get("mcp") or {}).get("enabled", True):
        try:
            mcp_server.start()
            print(f"MCP_URLS={mcp_server.describe().get('urls')}", flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"MCP_ERROR={exc}", flush=True)
    backend.mcp_reload_cb = lambda: mcp_server.start()

    if args.start:
        try:
            backend.set_service_enabled(True)
            print("SERVICE=started", flush=True)
        except UserError as exc:
            print(f"SERVICE_ERROR={exc.message}", flush=True)

    stop = threading.Event()
    try:
        while not stop.wait(0.5):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        mcp_server.stop()
        backend.shutdown()
        server.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
