# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller onedir spec (portable: all paths are relative to the spec location)."""
import os
from PyInstaller.utils.hooks import collect_all

ROOT = os.path.abspath(os.path.join(SPECPATH, '..'))
WEB = os.path.join(ROOT, 'web')
ASSETS = os.path.join(ROOT, 'assets')

datas = [(WEB, 'web'), (ASSETS, 'assets')]
binaries = []
hiddenimports = [
    'pystray._win32', 'app.smb_script', 'app.mcp', 'app.mount', 'app.ui_window',
    # 内嵌面板窗口（WebView2 / pywebview + pythonnet）
    'webview', 'webview.platforms.edgechromium', 'webview.platforms.winforms',
    'clr', 'clr_loader', 'clr_loader.netfx', 'pythonnet',
]
tmp_ret = collect_all('pystray')
datas += tmp_ret[0]
binaries += tmp_ret[1]
hiddenimports += tmp_ret[2]


a = Analysis(
    [os.path.join(ROOT, 'packaging', 'entry.py')],
    pathex=[ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='CopyPartyPanel',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    version=os.path.join(ROOT, 'packaging', 'version_info.txt'),
    icon=[os.path.join(ROOT, 'assets', 'app.ico')],
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='CopyPartyPanel',
)
