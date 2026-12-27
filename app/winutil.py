"""Small Windows-specific helpers (mutex, clipboard, autostart, pickers, browser)."""
from __future__ import annotations

import ctypes
import hashlib
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from pathlib import Path

from app import APP_ID
from app.smb_script import PS_SMB_SCRIPT
from app.utils import data_dir, install_root

LOG = logging.getLogger(__name__)
IS_WINDOWS = sys.platform == "win32"
CREATE_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0
DETACHED_PROCESS = 0x00000008 if IS_WINDOWS else 0
AUTOSTART_VALUE = APP_ID
AUTOSTART_TASK = APP_ID
SMB_SHARE_NAME = "CopyParty"
SMB_SHARE_DESC = "CopyParty 面板自动创建（由面板管理）"
SMB_PORT = 445
SMB_FIREWALL_RULE = "CopyParty Panel (SMB 445)"
MCP_FIREWALL_RULE = "CopyParty Panel (MCP)"
SMB_ANON_MARKER = "smb_anonymous.json"


class SingleInstance:
    """Named mutex so only one tray process runs per data directory."""

    def __init__(self, key: str) -> None:
        self._key = key
        self._handle = None
        self._kernel32 = None

    def acquire(self) -> bool:
        if not IS_WINDOWS:
            return True
        digest = hashlib.sha1(self._key.lower().encode("utf-8", errors="replace")).hexdigest()[:16]
        self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._kernel32.CreateMutexW.restype = ctypes.c_void_p
        self._kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        self._handle = self._kernel32.CreateMutexW(None, False, f"Local\\{APP_ID}-{digest}")
        err = ctypes.get_last_error()
        return not (self._handle and err == 183)

    def release(self) -> None:
        if IS_WINDOWS and self._kernel32 and self._handle:
            try:
                self._kernel32.CloseHandle(ctypes.c_void_p(self._handle))
            except Exception:
                pass
            self._handle = None


def copy_text(text: str) -> bool:
    """Put unicode text on the Windows clipboard without extra dependencies."""
    if not IS_WINDOWS:
        return False
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GlobalAlloc.restype = ctypes.c_void_p
        kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
        kernel32.GlobalLock.restype = ctypes.c_void_p
        kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
        kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
        kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
        user32.OpenClipboard.argtypes = [ctypes.c_void_p]
        user32.SetClipboardData.restype = ctypes.c_void_p
        user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]

        data = (text + "\0").encode("utf-16-le")
        handle = kernel32.GlobalAlloc(0x0002, len(data))
        if not handle:
            return False
        locked = kernel32.GlobalLock(handle)
        if not locked:
            kernel32.GlobalFree(handle)
            return False
        ctypes.memmove(locked, data, len(data))
        kernel32.GlobalUnlock(handle)

        for _ in range(12):
            if user32.OpenClipboard(None):
                break
            import time

            time.sleep(0.03)
        else:
            kernel32.GlobalFree(handle)
            return False
        try:
            user32.EmptyClipboard()
            if not user32.SetClipboardData(13, handle):  # CF_UNICODETEXT
                kernel32.GlobalFree(handle)
                return False
            handle = None
            return True
        finally:
            user32.CloseClipboard()
    except Exception:
        LOG.exception("clipboard copy failed")
        return False


def _run_key():
    import winreg

    return winreg.OpenKey(
        winreg.HKEY_CURRENT_USER,
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        0,
        winreg.KEY_READ | winreg.KEY_SET_VALUE,
    )


def _legacy_autostart_enabled() -> bool:
    if not IS_WINDOWS:
        return False
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_READ
        ) as key:
            value, _ = winreg.QueryValueEx(key, AUTOSTART_VALUE)
            return bool(str(value).strip())
    except Exception:
        return False


def _delete_legacy_autostart() -> None:
    if not IS_WINDOWS:
        return
    try:
        import winreg

        with _run_key() as key:
            try:
                winreg.DeleteValue(key, AUTOSTART_VALUE)
            except FileNotFoundError:
                pass
    except Exception:
        LOG.warning("failed to delete legacy autostart value", exc_info=True)


def _task_file() -> str:
    root = os.environ.get("SystemRoot") or r"C:\Windows"
    return os.path.join(root, "System32", "Tasks", AUTOSTART_TASK)


def _autostart_task_exists() -> bool:
    if not IS_WINDOWS:
        return False
    try:
        return os.path.isfile(_task_file())
    except OSError:
        return False


def get_autostart() -> bool:
    """Autostart is either a logon scheduled task (elevated, no UAC) or the legacy HKCU Run value."""
    return _autostart_task_exists() or _legacy_autostart_enabled()


def _run_hidden(cmd: list[str], timeout: int = 30) -> int:
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
            timeout=timeout,
        )
        return int(proc.returncode)
    except Exception:
        LOG.warning("command failed: %s", cmd[:2], exc_info=True)
        return -1


def set_autostart(enabled: bool) -> bool:
    """Enable/disable logon autostart.

    Preferred: a per-user ONLOGON scheduled task with highest privileges, so the
    app starts elevated without a UAC prompt. Falls back to the classic HKCU Run
    value when task creation is unavailable.
    """
    if not IS_WINDOWS:
        return False
    if not enabled:
        if _autostart_task_exists() or is_admin():
            schtasks = shutil.which("schtasks") or "schtasks"
            _run_hidden([schtasks, "/Delete", "/TN", AUTOSTART_TASK, "/F"])
        _delete_legacy_autostart()
        return True

    exe = app_exe()
    schtasks = shutil.which("schtasks") or "schtasks"
    tr = f'"{exe}" --autostart'
    rc = _run_hidden(
        [schtasks, "/Create", "/TN", AUTOSTART_TASK, "/TR", tr, "/SC", "ONLOGON", "/RL", "HIGHEST", "/F"]
    )
    if rc == 0:
        _delete_legacy_autostart()
        return True
    LOG.warning("scheduled task autostart failed (rc=%s); falling back to HKCU Run", rc)

    import winreg

    with _run_key() as key:
        command = f'"{exe}" --autostart'
        winreg.SetValueEx(key, AUTOSTART_VALUE, 0, winreg.REG_SZ, command)
    return True


def relaunch_as_admin(argv: list[str] | None = None) -> bool:
    """Start a new elevated copy of this process (UAC prompt). Returns True when launched."""
    if not IS_WINDOWS:
        return False
    extra = list(argv or [])
    try:
        if getattr(sys, "frozen", False):
            exe = str(Path(sys.executable).resolve())
            params = subprocess.list2cmdline(extra)
        else:
            root = Path(__file__).resolve().parent.parent
            entry = root / "packaging" / "entry.py"
            exe = str(Path(sys.executable).resolve())
            params = subprocess.list2cmdline([str(entry)] + extra)
        shell32 = ctypes.WinDLL("shell32", use_last_error=True)
        shell32.ShellExecuteW.restype = ctypes.c_void_p
        shell32.ShellExecuteW.argtypes = [
            ctypes.c_void_p,
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_int,
        ]
        rc = shell32.ShellExecuteW(None, "runas", exe, params, None, 1)
        return int(rc or 0) > 32
    except Exception:
        LOG.exception("failed to relaunch as administrator")
        return False


def is_admin() -> bool:
    if not IS_WINDOWS:
        return False
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def _powershell() -> str | None:
    for name in ("powershell.exe", "powershell", "pwsh.exe", "pwsh"):
        p = shutil.which(name)
        if p:
            return p
    return None


_PICKER_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Opacity = 0
$owner.Show()
try {
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = $env:CPP_PICKER_DESC
  $dlg.ShowNewFolderButton = $true
  if ($env:CPP_PICKER_INITIAL -and (Test-Path -LiteralPath $env:CPP_PICKER_INITIAL)) {
    $dlg.SelectedPath = $env:CPP_PICKER_INITIAL
  }
  $res = $dlg.ShowDialog($owner)
  if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::Out.Write($dlg.SelectedPath)
  }
} finally {
  $owner.Close()
  $owner.Dispose()
}
"""


def pick_folder(initial: str = "", description: str = "选择要共享的文件夹") -> str:
    """Show the native Windows folder picker. Returns '' when cancelled."""
    if not IS_WINDOWS:
        return ""
    ps = _powershell()
    if not ps:
        raise RuntimeError("系统中未找到 PowerShell，无法打开文件夹选择窗口")
    env = os.environ.copy()
    env["CPP_PICKER_DESC"] = description
    env["CPP_PICKER_INITIAL"] = initial or ""
    creation = CREATE_NO_WINDOW
    proc = subprocess.run(
        [ps, "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", _PICKER_SCRIPT],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        creationflags=creation,
        timeout=900,
    )
    if proc.returncode != 0:
        err = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise RuntimeError(err or "文件夹选择窗口异常退出")
    path = (proc.stdout or b"").decode("utf-8-sig", errors="replace").strip()
    return path


def find_app_browser() -> str | None:
    if not IS_WINDOWS:
        return None
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        os.path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return None


# 面板窗口：优先使用程序自带的 WebView2 内嵌窗口（子进程 app.ui_window，--ui-window），
# 由主进程记住句柄并在退出时结束；仅当内嵌窗口不可用时才回退到 Edge/Chrome --app 窗口
# （独立临时浏览器配置）。两种方式都不影响用户自己的浏览器。
_APP_WINDOW: tuple[subprocess.Popen | None, str] = (None, "")
_APP_JOB: "JobGuard | None" = None
_APP_WINDOW_LOCK = threading.RLock()


def _ui_root() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("TEMP") or tempfile.gettempdir()
    return os.path.join(base, "CopyPartyPanel", "ui")


def _sweep_ui_profiles(prefixes: tuple[str, ...] = ("wv-", "run-"), tries: int = 5) -> None:
    """Remove leftover per-window browser/WebView2 data dirs, retrying while files unlock."""
    root = _ui_root()
    for _ in range(tries):
        try:
            if not os.path.isdir(root):
                return
            names = [n for n in os.listdir(root) if n.startswith(prefixes)]
            if not names:
                return
            for name in names:
                shutil.rmtree(os.path.join(root, name), ignore_errors=True)
            if not [n for n in os.listdir(root) if n.startswith(prefixes)]:
                return
        except Exception:
            LOG.debug("failed to sweep UI profiles under %s", root, exc_info=True)
            return
        threading.Event().wait(0.35)


def _new_app_profile() -> str:
    """Create an ephemeral browser profile dir for the fallback --app window and sweep stale ones."""
    root = _ui_root()
    try:
        os.makedirs(root, exist_ok=True)
        _sweep_ui_profiles(("run-",))
        return tempfile.mkdtemp(prefix="run-", dir=root)
    except Exception:
        LOG.debug("failed to create UI browser profile under %s", root, exc_info=True)
        try:
            return tempfile.mkdtemp(prefix="cpp-ui-")
        except Exception:
            return ""


def _app_window_args(browser: str, panel_url: str, profile: str) -> list[str]:
    args = [
        browser,
        f"--app={panel_url}",
        "--window-size=1360,940",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
    ]
    if profile:
        args.append(f"--user-data-dir={profile}")
    return args


def _embedded_window_cmd(panel_url: str) -> tuple[list[str], str | None]:
    """Command line for the embedded WebView2 window child process."""
    exe = str(Path(sys.executable).resolve())
    if getattr(sys, "frozen", False):
        return [exe, "--ui-window", "--ui-url", panel_url], None
    root = str(Path(__file__).resolve().parent.parent)
    return [exe, "-m", "app.main", "--ui-window", "--ui-url", panel_url], root


def _focus_existing_window() -> bool:
    """Bring the already-open embedded panel window back to the foreground."""
    if not IS_WINDOWS:
        return False
    try:
        from app import APP_NAME

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.FindWindowW.restype = ctypes.c_void_p
        user32.FindWindowW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p]
        user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
        user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
        hwnd = user32.FindWindowW(None, APP_NAME)
        if not hwnd:
            return False
        user32.ShowWindow(ctypes.c_void_p(hwnd), 9)  # SW_RESTORE
        user32.SetForegroundWindow(ctypes.c_void_p(hwnd))
        return True
    except Exception:
        LOG.debug("focus existing panel window failed", exc_info=True)
        return False


def open_dashboard(panel_url: str) -> bool:
    """Open the management UI window.

    Preferred: the embedded WebView2 window (a child process of this program, no browser
    chrome, closes together with the app). Fallback: Edge/Chrome ``--app`` window in a
    throw-away profile, and finally the system default browser.
    """
    global _APP_WINDOW, _APP_JOB
    with _APP_WINDOW_LOCK:
        prev_proc, prev_profile = _APP_WINDOW
        if prev_proc is not None and prev_proc.poll() is None:
            # 已有面板窗口：把它带到前台（句柄保持不变）
            if prev_profile:
                browser = find_app_browser()
                if browser:
                    try:
                        subprocess.Popen(
                            _app_window_args(browser, panel_url, prev_profile),
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            creationflags=DETACHED_PROCESS if IS_WINDOWS else 0,
                        )
                        return True
                    except Exception:
                        LOG.debug("failed to re-activate browser window", exc_info=True)
            _focus_existing_window()
            return True
        if _APP_JOB is not None:
            # 上一个窗口已被用户关闭：释放其 Job 句柄，避免句柄泄漏
            try:
                _APP_JOB.close()
            except Exception:
                LOG.debug("closing stale UI job failed", exc_info=True)
            _APP_JOB = None
        _APP_WINDOW = (None, "")

        # 1) 内嵌 WebView2 窗口（系统没有 WebView2 运行时则直接走浏览器回退）
        try:
            from app.ui_window import webview2_available

            has_webview2 = webview2_available()
        except Exception:
            LOG.debug("webview2 availability check failed", exc_info=True)
            has_webview2 = False
        if has_webview2:
            try:
                cmd, cwd = _embedded_window_cmd(panel_url)
                proc = subprocess.Popen(
                    cmd,
                    cwd=cwd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=CREATE_NO_WINDOW if IS_WINDOWS else 0,
                )
                job = JobGuard()
                job.assign(proc.pid, getattr(proc, "_handle", None))
                deadline = time.monotonic() + 1.5
                while time.monotonic() < deadline and proc.poll() is None:
                    time.sleep(0.1)
                if proc.poll() is None:
                    _APP_WINDOW = (proc, "")
                    _APP_JOB = job
                    LOG.info("embedded panel window opened: pid=%s", proc.pid)
                    return True
                LOG.warning("embedded panel window exited early (rc=%s); falling back to browser", proc.poll())
                job.close()
            except Exception:
                LOG.exception("failed to launch embedded panel window")
        else:
            LOG.info("WebView2 runtime unavailable; falling back to browser window")

        # 2) 回退：Edge/Chrome --app 窗口
        browser = find_app_browser()
        if browser:
            try:
                profile = _new_app_profile()
                proc = subprocess.Popen(
                    _app_window_args(browser, panel_url, profile),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=DETACHED_PROCESS if IS_WINDOWS else 0,
                )
                _APP_WINDOW = (proc, profile)
                LOG.info("panel window opened: pid=%s profile=%s", proc.pid, profile)
                return True
            except Exception:
                LOG.exception("failed to launch app-mode browser")

    # 3) 回退：系统默认浏览器
    try:
        return bool(webbrowser.open(panel_url))
    except Exception:
        LOG.exception("failed to open browser")
        return False


def close_dashboard(timeout: float = 1.5) -> None:
    """Close the panel window opened by open_dashboard(), if it is still open."""
    global _APP_WINDOW, _APP_JOB
    with _APP_WINDOW_LOCK:
        proc, profile = _APP_WINDOW
        job = _APP_JOB
        _APP_WINDOW = (None, "")
        _APP_JOB = None
    alive = bool(proc is not None and proc.poll() is None)
    LOG.info("close_dashboard: pid=%s alive=%s", getattr(proc, "pid", None), alive)
    if alive:
        if IS_WINDOWS:
            # 先礼貌关闭（taskkill 不带 /F 发送 WM_CLOSE），超时再强制结束整棵进程树
            for force in (False, True):
                cmd = ["taskkill", "/T", "/PID", str(proc.pid)]
                if force:
                    cmd.insert(1, "/F")
                try:
                    subprocess.run(
                        cmd,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        creationflags=CREATE_NO_WINDOW,
                        timeout=5,
                    )
                except Exception:
                    LOG.debug("taskkill for panel window failed", exc_info=True)
                try:
                    proc.wait(timeout=timeout if not force else 1.5)
                    break
                except Exception:
                    continue
        else:
            try:
                proc.terminate()
            except Exception:
                LOG.debug("terminate panel window failed", exc_info=True)
    if job is not None:
        try:
            # 关闭 Job 句柄：KILL_ON_JOB_CLOSE 确保窗口子进程（含 WebView2 子进程）不会残留
            job.close()
        except Exception:
            LOG.debug("closing UI job object failed", exc_info=True)
    if profile:
        # 浏览器退出后清理临时配置目录；仍被占用时留给下次启动清扫
        for _ in range(2):
            shutil.rmtree(profile, ignore_errors=True)
            if not os.path.isdir(profile):
                break
            try:
                threading.Event().wait(0.3)
            except Exception:
                break
    _sweep_ui_profiles()


def open_url(url: str) -> None:
    try:
        webbrowser.open(url)
    except Exception:
        LOG.exception("failed to open url %s", url)


def open_folder(path: str | Path) -> None:
    if IS_WINDOWS:
        try:
            os.startfile(str(path))  # type: ignore[attr-defined]
            return
        except Exception:
            LOG.exception("os.startfile failed")
    open_url(Path(path).resolve().as_uri())


def repair_firewall(rule_name: str, program: Path) -> tuple[bool, str]:
    """(Re)create an inbound allow rule for copyparty.exe (all ports/profiles)."""
    if not IS_WINDOWS:
        return False, "仅支持 Windows 防火墙"
    if not is_admin():
        return False, "需要管理员权限才能修改 Windows 防火墙。请右键以管理员身份运行“CopyParty 面板”，或重新运行安装程序。"
    netsh = shutil.which("netsh") or "netsh"
    base = [netsh, "advfirewall", "firewall"]
    try:
        subprocess.run(
            base + ["delete", "rule", f"name={rule_name}"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        proc = subprocess.run(
            base
            + [
                "add",
                "rule",
                f"name={rule_name}",
                "dir=in",
                "action=allow",
                f"program={program}",
                "enable=yes",
                "profile=any",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        out = ((proc.stdout or b"") + (proc.stderr or b"")).decode("mbcs", errors="replace").strip()
        if proc.returncode == 0:
            return True, "防火墙规则已生效：已允许 copyparty.exe 通过 Windows 防火墙。"
        return False, f"防火墙规则添加失败（退出码 {proc.returncode}）：{out or '未知错误'}"
    except Exception as exc:
        return False, f"防火墙规则设置失败：{exc}"


def ensure_mcp_firewall(port: int) -> tuple[bool, str]:
    """(Re)create an inbound TCP allow rule for the MCP port (any profile)."""
    rule_name = MCP_FIREWALL_RULE
    if not IS_WINDOWS:
        return False, "仅支持 Windows 防火墙"
    if not is_admin():
        return False, "需要管理员权限才能修改 Windows 防火墙。请右键以管理员身份运行“CopyParty 面板”。"
    netsh = shutil.which("netsh") or "netsh"
    base = [netsh, "advfirewall", "firewall"]
    try:
        subprocess.run(
            base + ["delete", "rule", f"name={rule_name}"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        proc = subprocess.run(
            base
            + [
                "add",
                "rule",
                f"name={rule_name}",
                "dir=in",
                "action=allow",
                "protocol=tcp",
                f"localport={int(port)}",
                "enable=yes",
                "profile=any",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        out = ((proc.stdout or b"") + (proc.stderr or b"")).decode("mbcs", errors="replace").strip()
        if proc.returncode == 0:
            return True, f"防火墙规则已生效：已放行 MCP 端口 {port}（TCP）。"
        return False, f"MCP 防火墙规则添加失败（退出码 {proc.returncode}）：{out or '未知错误'}"
    except Exception as exc:
        return False, f"MCP 防火墙规则设置失败：{exc}"


# The SMB helper script lives in app.smb_script (imported at the top).


def _run_ps_json(script: str, env: dict[str, str], timeout: int = 150) -> dict:
    ps = _powershell()
    if not ps:
        raise RuntimeError("系统中未找到 PowerShell，无法配置 SMB 共享")
    # A temp .ps1 (UTF-8 with BOM, which PowerShell 5.1 reads correctly) avoids both the
    # 32K command-line limit of -EncodedCommand and the ANSI codepage mangling of -Command.
    tmp = Path(os.environ.get("TEMP") or tempfile.gettempdir()) / f"cpp_smb_{os.getpid()}_{uuid.uuid4().hex[:8]}.ps1"
    try:
        tmp.write_text(script, encoding="utf-8-sig")
        proc = subprocess.run(
            [ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(tmp)],
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=timeout,
        )
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass
    text = (proc.stdout or b"").decode("utf-8", errors="replace").strip()
    data = None
    if text:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            try:
                data = json.loads(text[start : end + 1])
            except Exception:
                data = None
    if isinstance(data, dict) and "ok" in data:
        return data
    err = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
    if not err:
        err = text[-400:] if text else f"PowerShell 执行失败（退出码 {proc.returncode}）"
    raise RuntimeError(err)


def ensure_smb_firewall() -> tuple[bool, str]:
    """Create the inbound TCP 445 allow rule (all profiles, including overlay adapters)."""
    if not IS_WINDOWS:
        return False, "仅支持 Windows 防火墙"
    if not is_admin():
        return False, "需要管理员权限才能修改 Windows 防火墙。请以管理员身份运行“CopyParty 面板”，或重新运行安装程序。"
    netsh = shutil.which("netsh") or "netsh"
    base = [netsh, "advfirewall", "firewall"]
    try:
        subprocess.run(
            base + ["delete", "rule", f"name={SMB_FIREWALL_RULE}"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        proc = subprocess.run(
            base
            + [
                "add",
                "rule",
                f"name={SMB_FIREWALL_RULE}",
                "dir=in",
                "action=allow",
                "protocol=TCP",
                f"localport={SMB_PORT}",
                "enable=yes",
                "profile=any",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=30,
        )
        out = ((proc.stdout or b"") + (proc.stderr or b"")).decode("mbcs", errors="replace").strip()
        if proc.returncode == 0:
            return True, f"SMB（TCP {SMB_PORT}）入站规则已生效"
        return False, f"SMB 防火墙规则添加失败（退出码 {proc.returncode}）：{out or '未知错误'}"
    except Exception as exc:
        return False, f"SMB 防火墙规则设置失败：{exc}"


def smb_anonymous_marker_exists() -> bool:
    try:
        return (data_dir() / SMB_ANON_MARKER).exists()
    except Exception:
        return False


def apply_smb_shares(items: list[dict]) -> tuple[bool, str, list[dict]]:
    """Reconcile the native Windows SMB shares for every enabled folder.

    ``items`` is a list of ``{name, folder, writable, anonymous}``. Shares created
    by the panel earlier that are missing from the list are removed, and the
    anonymous-access policy follows the items flagged ``anonymous``.
    Returns ``(ok, message, failed)`` where ``failed`` holds ``{name, message}``.
    """
    if not items:
        ok, msg = remove_smb_share()
        return ok, msg, []
    if not IS_WINDOWS:
        return False, "SMB 共享仅支持 Windows 系统", []
    if not is_admin():
        return (
            False,
            "配置 SMB 共享需要管理员权限。请以管理员身份运行“CopyParty 面板”（安装后默认会请求管理员权限），或重新运行安装程序。",
            [],
        )
    ok, msg = ensure_smb_firewall()
    if not ok:
        return False, msg, []
    clean = []
    for it in items:
        clean.append(
            {
                "name": str(it.get("name") or "").strip(),
                "folder": str(it.get("folder") or "").strip(),
                "writable": bool(it.get("writable")),
                "anonymous": bool(it.get("anonymous")),
            }
        )
    env = os.environ.copy()
    env["CPP_SMB_MODE"] = "apply"
    env["CPP_SMB_ITEMS"] = json.dumps(clean, ensure_ascii=False)
    env["CPP_SMB_DESC"] = SMB_SHARE_DESC
    env["CPP_DATA_DIR"] = str(data_dir())
    try:
        data = _run_ps_json(PS_SMB_SCRIPT, env, timeout=150)
    except Exception as exc:
        return False, f"SMB 共享配置失败：{exc}", []
    text = str(data.get("message") or "").strip()
    failed = data.get("failed") if isinstance(data.get("failed"), list) else []
    if data.get("ok"):
        return True, text or "SMB 共享已就绪", []
    return False, text or "SMB 共享配置失败", failed


def remove_smb_share() -> tuple[bool, str]:
    """Remove every panel-managed SMB share and roll anonymous settings back."""
    if not IS_WINDOWS:
        return False, "SMB 共享仅支持 Windows 系统"
    if not is_admin():
        return False, "停止 SMB 共享需要管理员权限。请以管理员身份运行“CopyParty 面板”。"
    env = os.environ.copy()
    env["CPP_SMB_MODE"] = "remove"
    env["CPP_SMB_DESC"] = SMB_SHARE_DESC
    env["CPP_DATA_DIR"] = str(data_dir())
    try:
        data = _run_ps_json(PS_SMB_SCRIPT, env, timeout=150)
    except Exception as exc:
        return False, f"清理 SMB 共享失败：{exc}"
    text = str(data.get("message") or "").strip()
    if data.get("ok"):
        return True, text or "SMB 共享已停止"
    return False, text or "清理 SMB 共享失败"


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", ctypes.c_ulong),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", ctypes.c_ulong),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", ctypes.c_ulong),
        ("SchedulingClass", ctypes.c_ulong),
    ]


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_ulonglong),
        ("WriteOperationCount", ctypes.c_ulonglong),
        ("OtherOperationCount", ctypes.c_ulonglong),
        ("ReadTransferCount", ctypes.c_ulonglong),
        ("WriteTransferCount", ctypes.c_ulonglong),
        ("OtherTransferCount", ctypes.c_ulonglong),
    ]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class JobGuard:
    """Windows Job Object: kills copyparty and all its Nuitka child processes.

    KILL_ON_JOB_CLOSE guarantees no orphaned copyparty.exe survives if the
    panel crashes or is killed from Task Manager.
    """

    def __init__(self) -> None:
        self._handle = None
        self._kernel32 = None

    def assign(self, pid: int, raw_handle: int | None) -> bool:
        if not IS_WINDOWS:
            return False
        try:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateJobObjectW.restype = ctypes.c_void_p
            k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
            k32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong]
            k32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            k32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            job = k32.CreateJobObjectW(None, None)
            if not job:
                return False
            info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE
            ok1 = k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
            # A process handle must be opened for assignment; Popen._handle is
            # exactly that, but fall back to OpenProcess if unavailable.
            if raw_handle:
                hproc = ctypes.c_void_p(raw_handle)
                close_after = False
            else:
                k32.OpenProcess.restype = ctypes.c_void_p
                k32.OpenProcess.argtypes = [ctypes.c_uint, ctypes.c_bool, ctypes.c_uint]
                hproc = ctypes.c_void_p(k32.OpenProcess(0x0100 | 0x0001 | 0x0200, False, pid))
                close_after = True
            ok2 = bool(hproc.value) and bool(k32.AssignProcessToJobObject(job, hproc))
            if close_after and hproc.value:
                k32.CloseHandle(hproc)
            if not ok1 or not ok2:
                LOG.warning("could not assign copyparty to job object (err=%s)", ctypes.get_last_error())
                k32.CloseHandle(ctypes.c_void_p(job))
                return False
            self._handle = job
            self._kernel32 = k32
            return True
        except Exception:
            LOG.exception("job object assignment failed")
            return False

    def terminate(self) -> None:
        if self._handle and self._kernel32:
            try:
                self._kernel32.TerminateJobObject(ctypes.c_void_p(self._handle), 1)
            except Exception:
                LOG.exception("TerminateJobObject failed")
            self.close()

    def close(self) -> None:
        if self._handle and self._kernel32:
            try:
                self._kernel32.CloseHandle(ctypes.c_void_p(self._handle))
            except Exception:
                pass
        self._handle = None
        self._kernel32 = None


def kill_process_tree(proc) -> None:
    """Kill a Popen process plus all children (copyparty.exe is a multi-process bundle)."""
    pid = getattr(proc, "pid", None)
    if IS_WINDOWS and pid:
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW,
                timeout=15,
            )
        except Exception:
            LOG.warning("taskkill failed for pid %s", pid)
    try:
        proc.wait(timeout=4)
    except Exception:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def app_exe() -> Path:
    return Path(sys.executable).resolve() if getattr(sys, "frozen", False) else (install_root() / "CopyPartyPanel.exe")
