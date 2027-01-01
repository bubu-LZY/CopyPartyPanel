'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync, execFile } = require('child_process');
const { Service } = require('./manager');
const QRCode = require('qrcode');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'CopyPartyPanel';

let win = null;
let tray = null;
let service = null;
let quitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const isSilentBoot = process.argv.includes('--autostart') && !process.env.CPP_SHOT;

function regQueryAutostart() {
  try {
    const out = execFileSync('reg', ['query', RUN_KEY, '/v', RUN_NAME], { encoding: 'utf8', windowsHide: true });
    return out.includes(RUN_NAME);
  } catch {
    return false;
  }
}

function setAutostart(on) {
  const exe = process.execPath;
  try {
    if (on) {
      execFileSync('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', `"${exe}" --autostart`, '/f'], { windowsHide: true });
    } else {
      execFileSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { windowsHide: true });
    }
  } catch { /* ignore */ }
  return regQueryAutostart();
}

function statusWithExtras() {
  return { ...service.getStatus(), autostart: regQueryAutostart() };
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send('state', statusWithExtras());
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(__dirname, 'assets', 'app.ico');
  const img = nativeImage.createFromPath(iconPath);
  tray = new Tray(img.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, 'assets', 'app.png')) : img);
  tray.setToolTip('CopyParty 面板');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开面板', click: () => showWindow() },
      { label: '启动服务', click: () => { service.start().catch(() => {}); } },
      { label: '停止服务', click: () => { service.stop().catch(() => {}); } },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } },
    ])
  );
  tray.on('double-click', () => showWindow());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: '#f5f6f8',
    title: 'CopyParty 面板',
    icon: path.join(__dirname, 'assets', 'app.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('ready-to-show', () => { if (!isSilentBoot) win.show(); });
  win.on('closed', () => { win = null; });
  if (process.env.CPP_AUTOSTART) setTimeout(() => { if (!service.state.running) service.start().catch(() => {}); }, 400);
  if (process.env.CPP_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.CPP_SHOT_SCROLL) {
            await win.webContents.executeJavaScript('document.querySelector(".content").scrollTop = 99999');
            await new Promise((r) => setTimeout(r, 300));
          }
          if (process.env.CPP_SHOT_CLICK) {
            await win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(process.env.CPP_SHOT_CLICK)}).click()`);
            await new Promise((r) => setTimeout(r, Number(process.env.CPP_SHOT_CLICK_WAIT || 1500)));
          }
          const img = await win.webContents.capturePage();
          require('fs').writeFileSync(process.env.CPP_SHOT, img.toPNG());
          console.log('SHOT_SAVED ' + process.env.CPP_SHOT);
        } catch (e) { console.log('SHOT_FAIL ' + e.message); }
        if (process.env.CPP_SHOT_EXIT) app.exit(0);
      }, Number(process.env.CPP_SHOT_DELAY || 1500));
    });
  }
}

app.whenReady().then(() => {
  service = new Service({ onChange: () => broadcast() });
  createTray();
  createWindow();

  // 开机静默启动：只拉起勾选了「开机自动运行」的连接，窗口不弹出（托盘可打开）
  const autoShares = service.cfg.shares.filter((s) => s.enabled && s.autoStart);
  if (autoShares.length) {
    setTimeout(() => {
      service.start({ autoOnly: true }).catch(() => {});
      service.mountAction('auto').catch(() => {});
    }, 300);
  }

  ipcMain.handle('state', () => statusWithExtras());
  ipcMain.handle('save-config', (_e, cfg) => {
    const saved = service.saveConfig(cfg);
    if (service.state.running) {
      service.stop().then(() => service.start()).catch(() => {});
    }
    return { config: saved, status: statusWithExtras() };
  });
  ipcMain.handle('start', async () => {
    try { await service.start(); return statusWithExtras(); } catch (e) { service.setState({ running: false, error: String(e && e.message ? e.message : e) }); return statusWithExtras(); }
  });
  ipcMain.handle('stop', async () => { await service.stop(); return statusWithExtras(); });
  ipcMain.handle('set-autostart', (_e, on) => ({ autostart: setAutostart(!!on) }));
  ipcMain.handle('mount-action', async (_e, action, payload) => {
    const res = await service.mountAction(action, payload || {});
    return { ...res, status: statusWithExtras() };
  });
  ipcMain.handle('install-winfsp', async () => {
    const msi = path.join(__dirname, '..', 'vendor', 'winfsp', 'winfsp-2.2.26215.msi');
    if (!fs.existsSync(msi)) return { ok: false, message: '未找到内置 WinFsp 安装包' };
    await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', `Start-Process -FilePath msiexec.exe -ArgumentList '/i "${msi}" /qn /norestart' -Verb RunAs -Wait`],
        { windowsHide: true },
        () => resolve()
      );
    });
    return { ok: service.mounts.hasWinFsp(), message: service.mounts.hasWinFsp() ? 'WinFsp 已安装' : '安装未完成或已取消' };
  });
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  });
  ipcMain.handle('qr', async (_e, text) => {
    try { return await QRCode.toDataURL(String(text), { margin: 1, width: 320 }); } catch { return ''; }
  });
  ipcMain.handle('copy', (_e, text) => { clipboard.writeText(String(text)); return true; });
  ipcMain.handle('open-url', (_e, url) => { shell.openExternal(String(url)); return true; });
  ipcMain.handle('open-data-dir', () => { shell.openPath(service.getStatus().dataDir); return true; });
  ipcMain.handle('reveal', (_e, p) => { if (p && fs.existsSync(p)) shell.openPath(p); return true; });
  ipcMain.handle('open-share-window', (_e, url) => {
    const w = new BrowserWindow({ width: 1100, height: 780, title: '共享内容', autoHideMenuBar: true });
    w.loadURL(url);
    return true;
  });
});

app.on('second-instance', () => showWindow());

app.on('window-all-closed', () => { if (!tray) app.quit(); });

app.on('before-quit', async (e) => {
  if (quitting || !service) return;
  quitting = true;
  e.preventDefault();
  try { await service.stop(); } catch { /* ignore */ }
  try { await service.unmountAll(); } catch { /* ignore */ }
  app.exit(0);
});
