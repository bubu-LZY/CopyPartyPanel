'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, clipboard, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { Service } = require('./manager');
const QRCode = require('qrcode');

const APP_ID = 'com.copyparty.panel';
const INDEX_FILE = path.join(__dirname, 'renderer', 'index.html');

let win = null;
let tray = null;
let service = null;
let cleanupDone = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  return;
}
app.setAppUserModelId(APP_ID);

const isSilentBoot = process.argv.includes('--autostart') && !process.env.CPP_SHOT;

function isTrusted(ev) {
  try {
    const url = ev && ev.senderFrame ? ev.senderFrame.url : '';
    return url === 'file:///' + INDEX_FILE.replace(/\\/g, '/').replace(/^\//, '') ||
      url === 'file://' + INDEX_FILE.replace(/\\/g, '/');
  } catch {
    return false;
  }
}

function statusWithExtras() {
  return service.getStatus();
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send('state', statusWithExtras());
  updateTray();
}

function updateTray() {
  if (!tray || !service) return;
  const st = service.getStatus();
  tray.setToolTip(`CopyParty 面板 · ${st.running ? '运行中' : '未启动'}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开面板', click: () => showWindow() },
    { label: '启动服务', enabled: !st.running, click: () => { service.start().catch(() => {}); } },
    { label: '停止服务', enabled: !!st.running, click: () => { service.stop().catch(() => {}); } },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]));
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
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  updateTray();
}

function createWindow() {
  if (win && !win.isDestroyed()) return;
  win = new BrowserWindow({
    width: 1240,
    height: 860,
    minWidth: 860,
    minHeight: 560,
    show: false,
    backgroundColor: '#f5f6f8',
    title: 'CopyParty 面板',
    icon: path.join(__dirname, 'assets', 'app.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://') || !url.toLowerCase().endsWith('index.html')) e.preventDefault();
  });
  win.loadFile(INDEX_FILE);
  win.on('ready-to-show', () => { if (!isSilentBoot) win.show(); });
  win.on('closed', () => { win = null; });

  if (!app.isPackaged && process.env.CPP_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.CPP_SHOT_SCROLL) {
            await win.webContents.executeJavaScript('document.querySelector(".content").scrollTop = 99999');
            await new Promise((r) => setTimeout(r, 300));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.CPP_SHOT, img.toPNG());
          console.log('SHOT_SAVED ' + process.env.CPP_SHOT);
        } catch (e) { console.log('SHOT_FAIL ' + e.message); }
        if (process.env.CPP_SHOT_EXIT) app.exit(0);
      }, Number(process.env.CPP_SHOT_DELAY || 1500));
    });
  }
}

app.whenReady().then(() => {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith('file://')) {
      callback({ responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'"],
      } });
    } else callback({ responseHeaders: details.responseHeaders });
  });

  service = new Service({ onChange: broadcast });
  service.autostartProvider = {
    get: () => app.getLoginItemSettings({ args: ['--autostart'] }).openAtLogin,
    set: (on) => {
      app.setLoginItemSettings({ openAtLogin: !!on, args: ['--autostart'] });
      return app.getLoginItemSettings({ args: ['--autostart'] }).openAtLogin;
    },
  };
  process.on('uncaughtException', (e) => { try { service.log('uncaughtException: ' + (e && e.message ? e.message : e)); } catch { /* ignore */ } });
  process.on('unhandledRejection', (e) => { try { service.log('unhandledRejection: ' + (e && e.message ? e.message : e)); } catch { /* ignore */ } });

  createTray();
  if (!isSilentBoot) createWindow();

  const autoShares = service.cfg.shares.filter((s) => s.enabled && s.autoStart);
  if (autoShares.length) {
    setTimeout(() => {
      service.start({ autoOnly: true }).catch(() => {});
      service.mountAction('auto').catch(() => {});
    }, 300);
  }
  if (!app.isPackaged && process.env.CPP_AUTOSTART) {
    setTimeout(() => { if (!service.state.running) service.start().catch(() => {}); }, 400);
  }

  ipcMain.handle('state', (ev) => { if (!isTrusted(ev)) return null; return statusWithExtras(); });
  ipcMain.handle('save-config', (ev, cfg) => {
    if (!isTrusted(ev)) return null;
    const saved = service.saveConfig(cfg);
    if (service.state.running) service.restartSoon();
    return { config: service.getStatus().config, status: statusWithExtras() };
  });
  ipcMain.handle('start', async (ev) => {
    if (!isTrusted(ev)) return null;
    try { await service.start(); return statusWithExtras(); }
    catch (e) { return statusWithExtras(); }
  });
  ipcMain.handle('stop', async (ev) => {
    if (!isTrusted(ev)) return null;
    await service.stop();
    return statusWithExtras();
  });
  ipcMain.handle('set-autostart', (ev, on) => {
    if (!isTrusted(ev)) return null;
    return { autostart: service.autostartProvider.set(!!on) };
  });
  ipcMain.handle('mount-action', async (ev, action, payload) => {
    if (!isTrusted(ev)) return null;
    const res = await service.mountAction(action, payload || {});
    return { ...res, status: statusWithExtras() };
  });
  ipcMain.handle('install-winfsp', async (ev) => {
    if (!isTrusted(ev)) return null;
    const msi = path.join(__dirname, '..', 'vendor', 'winfsp', 'winfsp-2.2.26215.msi');
    if (!fs.existsSync(msi)) return { ok: false, message: '未找到内置 WinFsp 安装包' };
    const quoted = msi.replace(/'/g, "''");
    const ps = `Start-Process -FilePath msiexec.exe -ArgumentList '/i "${quoted}" /qn /norestart' -Verb RunAs -Wait`;
    await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true }, () => resolve());
    });
    return { ok: service.mounts.hasWinFsp(), message: service.mounts.hasWinFsp() ? '已安装' : '安装未完成' };
  });
  ipcMain.handle('pick-folder', async (ev) => {
    if (!isTrusted(ev)) return '';
    const r = await dialog.showOpenDialog(win || undefined, { properties: ['openDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  });
  ipcMain.handle('qr', async (ev, text) => {
    if (!isTrusted(ev)) return '';
    try { return await QRCode.toDataURL(String(text).slice(0, 512), { margin: 1, width: 320 }); } catch { return ''; }
  });
  ipcMain.handle('copy', (ev, text) => { if (!isTrusted(ev)) return false; clipboard.writeText(String(text).slice(0, 4096)); return true; });
  ipcMain.handle('open-url', (ev, url) => {
    if (!isTrusted(ev)) return false;
    try {
      const u = new URL(String(url));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      shell.openExternal(u.toString());
      return true;
    } catch { return false; }
  });
  ipcMain.handle('open-data-dir', (ev) => { if (!isTrusted(ev)) return false; shell.openPath(service.getStatus().dataDir); return true; });
  ipcMain.handle('reveal', (ev, p) => {
    if (!isTrusted(ev)) return false;
    const target = path.resolve(String(p || ''));
    const allowed = (service.cfg.shares || []).some((s) => {
      const folder = path.resolve(String(s.folder || ''));
      return folder && (target === folder || target.startsWith(folder + path.sep));
    });
    if (allowed && fs.existsSync(target)) { shell.openPath(target); return true; }
    return false;
  });
  ipcMain.handle('open-share-window', (ev, url) => {
    if (!isTrusted(ev)) return false;
    const allowed = (service.getStatus().endpoints || []).some((e) => e.kind === 'http' && e.url === url);
    if (!allowed) return false;
    const w = new BrowserWindow({ width: 1100, height: 780, title: '共享内容', autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.loadURL(url);
    return true;
  });
});

app.on('second-instance', () => showWindow());
app.on('window-all-closed', () => { if (!tray) app.quit(); });

app.on('before-quit', (e) => {
  if (cleanupDone || !service) return;
  cleanupDone = true;
  e.preventDefault();
  const cleanup = (async () => {
    try { await service.stop(); } catch { /* ignore */ }
    try { await service.unmountAll(); } catch { /* ignore */ }
    app.exit(0);
  })();
  Promise.race([cleanup, new Promise((r) => setTimeout(r, 6000))]).then(() => app.exit(0));
});
