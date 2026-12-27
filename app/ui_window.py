"""内嵌管理面板窗口（WebView2）。

面板主进程（托盘）通过 ``CopyPartyPanel.exe --ui-window --ui-url <url>`` 拉起本模块，
由子进程在主线程里用 pywebview（Windows 上走 WebView2 / Edge Chromium 内核）创建
一个独立的原生窗口，不依赖系统里的 Edge / Chrome 浏览器，也没有地址栏、标签页等
浏览器外壳。窗口属于本程序自己的进程树：关闭窗口只结束该子进程（托盘继续运行），
面板退出时由 ``app.winutil.close_dashboard()`` 结束它，即使面板异常崩溃也会因为
Job Object（KILL_ON_JOB_CLOSE）随主进程一起退出。
"""
from __future__ import annotations

import logging
import os
import shutil
import sys
import tempfile
import time

from app import APP_NAME

LOG = logging.getLogger("app.ui_window")
WINDOW_BG = "#f5f5f7"
WEBVIEW2_CLIENT = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"


def webview2_available() -> bool:
    """检测系统是否安装了 WebView2 运行时（Win11 / 新版 Edge 自带）。"""
    if not sys.platform.startswith("win"):
        return False
    try:
        import winreg
    except Exception:
        return False
    for hive, path in (
        (winreg.HKEY_LOCAL_MACHINE, rf"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
        (winreg.HKEY_LOCAL_MACHINE, rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
        (winreg.HKEY_CURRENT_USER, rf"SOFTWARE\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT}"),
    ):
        try:
            with winreg.OpenKey(hive, path) as key:
                pv, _ = winreg.QueryValueEx(key, "pv")
                if str(pv).strip() and str(pv).strip() != "0.0.0.0":
                    return True
        except OSError:
            continue
    # 注册表缺失时再看安装目录（部分精简系统只保留了程序目录）
    for base in (
        os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        os.environ.get("ProgramFiles", r"C:\Program Files"),
    ):
        app_dir = os.path.join(base, "Microsoft", "EdgeWebView", "Application")
        try:
            if any(name[:1].isdigit() and os.path.isdir(os.path.join(app_dir, name)) for name in os.listdir(app_dir)):
                return True
        except OSError:
            continue
    return False


def _profile_dir() -> str:
    """每次打开窗口使用全新的 WebView2 数据目录，并顺手清理上次残留。"""
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("TEMP") or tempfile.gettempdir()
    root = os.path.join(base, "CopyPartyPanel", "ui")
    try:
        os.makedirs(root, exist_ok=True)
        for _ in range(3):
            stale = [n for n in os.listdir(root) if n.startswith("wv-")]
            if not stale:
                break
            for name in stale:
                shutil.rmtree(os.path.join(root, name), ignore_errors=True)
            time.sleep(0.25)
        return tempfile.mkdtemp(prefix="wv-", dir=root)
    except Exception:
        return ""


def _cleanup(path: str) -> None:
    if not path:
        return
    for _ in range(3):
        shutil.rmtree(path, ignore_errors=True)
        if not os.path.isdir(path):
            return
        time.sleep(0.3)


def run_window(url: str) -> int:
    """在当前（子）进程主线程里显示内嵌面板窗口，直到用户关闭窗口。"""
    if not url:
        return 2
    if not webview2_available():
        LOG.warning("WebView2 runtime not found; embedded panel window unavailable")
        return 4
    try:
        import webview
    except Exception:
        LOG.exception("pywebview is not available")
        return 3

    profile = _profile_dir()
    try:
        webview.create_window(
            APP_NAME,
            url=url,
            width=1360,
            height=940,
            min_size=(960, 620),
            background_color=WINDOW_BG,
            text_select=True,
            zoomable=False,
        )
        # 指定 edgechromium 即 WebView2；失败（例如系统缺少 WebView2 运行时）会抛异常，
        # 由主进程回退到 Edge/Chrome --app 窗口。
        webview.start(
            gui="edgechromium",
            private_mode=True,
            storage_path=profile or None,
            debug=False,
        )
        return 0
    except Exception:
        LOG.exception("embedded panel window failed")
        return 1
    finally:
        _cleanup(profile)
