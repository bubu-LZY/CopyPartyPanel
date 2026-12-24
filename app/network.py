"""Network adapter discovery and LAN / overlay classification."""
from __future__ import annotations

import json
import logging
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from app.utils import DEFAULT_OVERLAY_HINT, data_dir

LOG = logging.getLogger(__name__)
IS_WINDOWS = os.name == "nt"


class BindError(Exception):
    def __init__(self, message: str, code: str = "bind_unavailable") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


# (tag, keywords, priority) - lower priority number = preferred overlay adapter
_OVERLAY_RULES: list[tuple[str, tuple[str, ...], int]] = [
    ("Tailscale", ("tailscale",), 1),
    ("ZeroTier", ("zerotier",), 2),
    ("Radmin VPN", ("radmin",), 3),
    ("蒲公英 / Oray", ("oray", "pgy", "蒲公英", "贝锐"), 4),
    ("EasyTier", ("easytier",), 5),
    ("Hamachi", ("hamachi",), 6),
    ("NetBird", ("netbird",), 7),
    ("WireGuard", ("wireguard", "wintun"), 8),
    ("OpenVPN / TAP", ("openvpn", "tap-windows", "tap adapter", "tap-win", "tap0901"), 9),
    ("Cloudflare WARP", ("cloudflare", "warp"), 10),
    ("其他组网 / 隧道", ("vpn", "tunnel", "虚拟专用", "组网", "异地组网", "sangfor", "easyconnect", "anyconnect", "globalprotect", "fortinet", "fortissl", "深信服"), 30),
]

_VIRTUAL_LAN_WORDS = (
    "vethernet",
    "hyper-v",
    "vmware",
    "virtualbox",
    "vbox",
    "wsl",
    "docker",
    "loopback",
    "bluetooth",
    "蓝牙",
    "virtual",
    "虚拟",
    "host-only",
    "pseudo",
    "teredo",
    "isatap",
)

_NET_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$rows = @()
$adapters = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' })
foreach ($ad in $adapters) {
  $ips = @(Get-NetIPAddress -InterfaceIndex $ad.ifIndex -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -notlike '127.*' } | Select-Object -ExpandProperty IPAddress)
  if ($ips.Count -gt 0) {
    $rows += [pscustomobject]@{ name = [string]$ad.Name; desc = [string]$ad.InterfaceDescription; ips = @($ips) }
  }
}
$json = ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
if (-not $json) { $json = '[]' }
[IO.File]::WriteAllText($env:CPP_NET_FILE, $json, (New-Object System.Text.UTF8Encoding($false)))
"""

_cache_lock = threading.Lock()
_cache: dict[str, Any] = {"ts": 0.0, "data": None}


def _looks_overlay(text: str) -> tuple[str, int] | None:
    low = text.lower()
    for tag, words, prio in _OVERLAY_RULES:
        if any(w in low for w in words):
            return tag, prio
    return None


def _query_windows() -> list[dict[str, Any]]:
    """Query Get-NetAdapter/Get-NetIPAddress; results are written to a UTF-8 temp file."""
    for name in ("powershell.exe", "powershell", "pwsh.exe", "pwsh"):
        exe = shutil.which(name)
        if not exe:
            continue
        rel = data_dir() / "net_query.json"
        try:
            rel.write_text("", encoding="utf-8")
        except Exception:
            pass
        try:
            env = os.environ.copy()
            env["CPP_NET_FILE"] = str(rel)
            proc = subprocess.run(
                [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", _NET_SCRIPT],
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                creationflags=0x08000000,
                timeout=12,
            )
            if proc.returncode != 0:
                LOG.warning("powershell net query rc=%s err=%s", proc.returncode, proc.stderr[:300])
            raw = rel.read_text(encoding="utf-8-sig", errors="replace").strip()
            if not raw:
                return []
            data = json.loads(raw)
            if isinstance(data, dict):
                data = [data]
            out: list[dict[str, Any]] = []
            for row in data if isinstance(data, list) else []:
                ips = row.get("ips") or []
                if isinstance(ips, str):
                    ips = [ips]
                out.append({"name": str(row.get("name") or ""), "desc": str(row.get("desc") or ""), "ips": [str(x) for x in ips]})
            return out
        except Exception as exc:
            LOG.warning("network query failed via %s: %s", name, exc)
        return []
    return []


def _query_psutil() -> list[dict[str, Any]]:
    try:
        import psutil
    except Exception:
        return []
    out: list[dict[str, Any]] = []
    try:
        stats = psutil.net_if_stats()
        for name, addrs in psutil.net_if_addrs().items():
            if stats.get(name) is not None and not stats[name].isup:
                continue
            ips = []
            for a in addrs:
                if a.family == socket.AF_INET and a.address and not a.address.startswith(("127.", "169.254.")):
                    ips.append(a.address)
            if ips:
                out.append({"name": name, "desc": name, "ips": ips})
    except Exception as exc:
        LOG.warning("psutil network query failed: %s", exc)
    return out


def _default_route_ip() -> str | None:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(0.2)
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return None
    finally:
        s.close()


def _parse_ip(ip: str) -> tuple[int, ...]:
    try:
        parts = tuple(int(x) for x in ip.split("."))
        return parts if len(parts) == 4 else (999, 0, 0, 0)
    except Exception:
        return (999, 0, 0, 0)


def _is_private(ip: str) -> bool:
    p = _parse_ip(ip)
    return p[0] == 10 or (p[0] == 172 and 16 <= p[1] <= 31) or (p[0] == 192 and p[1] == 168)


def _discover() -> dict[str, Any]:
    rows = _query_windows() if IS_WINDOWS else []
    if not rows:
        rows = _query_psutil()
    default_ip = _default_route_ip()
    raw: list[dict[str, Any]] = []
    for row in rows:
        name = row.get("name", "").strip()
        desc = row.get("desc", "").strip()
        text = f"{name} {desc}"
        overlay = _looks_overlay(text)
        for ip in row.get("ips", []):
            ip = str(ip).strip()
            if not ip or ip.startswith(("127.", "169.254.", "0.")):
                continue
            try:
                socket.inet_aton(ip)
            except OSError:
                continue
            if overlay:
                tag, prio = overlay
                raw.append(
                    {
                        "ip": ip,
                        "name": name or desc or ip,
                        "desc": desc,
                        "kind": "overlay",
                        "tag": tag,
                        "_prio": prio,
                        "virtual": True,
                        "recommended": False,
                    }
                )
            else:
                low = text.lower()
                virtual = any(w in low for w in _VIRTUAL_LAN_WORDS)
                raw.append(
                    {
                        "ip": ip,
                        "name": name or desc or ip,
                        "desc": desc,
                        "kind": "lan",
                        "tag": "虚拟网卡" if virtual else "局域网",
                        "_prio": 100,
                        "virtual": virtual,
                        "recommended": False,
                    }
                )

    # pick recommended LAN adapter
    lans = [a for a in raw if a["kind"] == "lan"]
    if lans:
        def lan_score(a: dict[str, Any]) -> tuple:
            score = 0
            if a["ip"] == default_ip:
                score += 60
            if _is_private(a["ip"]):
                score += 25
            p = _parse_ip(a["ip"])
            if p[0] == 192 and p[1] == 168:
                score += 8
            if a["virtual"]:
                score -= 40
            low = (a["name"] + " " + a["desc"]).lower()
            if any(w in low for w in ("wi-fi", "wifi", "wlan", "wireless", "无线")):
                score += 6
            elif any(w in low for w in ("ethernet", "以太网")):
                score += 5
            return (score, -a["_prio"], tuple(-x for x in _parse_ip(a["ip"])), a["ip"] != default_ip)

        lans.sort(key=lan_score, reverse=True)
        lans[0]["recommended"] = True

    overs = [a for a in raw if a["kind"] == "overlay"]
    if overs:
        overs.sort(key=lambda a: (a["_prio"], _parse_ip(a["ip"])))
        overs[0]["recommended"] = True

    def out_sort(a: dict[str, Any]) -> tuple:
        return (0 if a["kind"] == "lan" else 1, 0 if a["recommended"] else 1, a["_prio"], _parse_ip(a["ip"]))

    raw.sort(key=out_sort)
    adapters = [{k: v for k, v in a.items() if not k.startswith("_")} for a in raw]
    return {
        "adapters": adapters,
        "lan_detected": any(a["kind"] == "lan" for a in adapters),
        "overlay_detected": any(a["kind"] == "overlay" for a in adapters),
        "default_ip": default_ip,
        "overlay_hint": DEFAULT_OVERLAY_HINT,
    }


def get_network(force: bool = False, max_age: float = 3.0) -> dict[str, Any]:
    now = time.monotonic()
    with _cache_lock:
        data = _cache.get("data")
        if not force and data is not None and now - float(_cache.get("ts") or 0) < max_age:
            return data
    data = _discover()
    with _cache_lock:
        _cache["ts"] = now
        _cache["data"] = data
    return data


def invalidate_cache() -> None:
    with _cache_lock:
        _cache["ts"] = 0.0
        _cache["data"] = None


def adapters_of_kind(net: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    return [a for a in net.get("adapters", []) if a.get("kind") == kind]


def recommended_of_kind(net: dict[str, Any], kind: str) -> dict[str, Any] | None:
    items = adapters_of_kind(net, kind)
    for a in items:
        if a.get("recommended"):
            return a
    return items[0] if items else None


def resolve_bind(mode: str, bind_ip: str, net: dict[str, Any]) -> dict[str, Any]:
    """Resolve mode + optional explicit IP into the adapter that copyparty binds to."""
    items = adapters_of_kind(net, mode)
    if bind_ip:
        for a in net.get("adapters", []):
            if a.get("ip") == bind_ip:
                if a.get("kind") != mode:
                    other = "局域网" if mode == "lan" else "组网"
                    raise BindError(f"所选 IP {bind_ip} 不属于{other}网卡，请重新选择共享范围或网卡。", "bind_wrong_kind")
                return a
        raise BindError(f"之前选择的网卡 IP {bind_ip} 已不可用，请在“共享范围”中重新选择网卡。", "bind_missing")
    rec = recommended_of_kind(net, mode)
    if rec is not None:
        return rec
    if mode == "overlay":
        raise BindError(DEFAULT_OVERLAY_HINT, "overlay_missing")
    raise BindError("未检测到可用的局域网网卡，请检查网络连接后重试。", "lan_missing")


def resolve_binds(mode: str, bind_ip: str, bind_ip_overlay: str, net: dict[str, Any]) -> list[dict[str, Any]]:
    """Resolve the sharing scope into every adapter copyparty should listen on.

    mode="lan"     -> one LAN adapter (bind_ip overrides the recommended one)
    mode="overlay" -> one overlay adapter (bind_ip overrides the recommended one)
    mode="both"    -> LAN adapter (bind_ip) + overlay adapter (bind_ip_overlay)
    """
    if mode == "both":
        out = [resolve_bind("lan", bind_ip, net)]
        try:
            out.append(resolve_bind("overlay", bind_ip_overlay, net))
        except BindError as exc:
            if exc.code == "overlay_missing":
                raise BindError(
                    "当前未检测到组网虚拟网卡，无法同时开启局域网与组网；请先安装并登录组网工具后重试，或改用“局域网共享”。",
                    "overlay_missing",
                ) from None
            raise
        return out
    return [resolve_bind(mode, bind_ip, net)]
