'use strict';
// 盘符挂载：SMB 走 Windows 原生 net use，WebDAV / FTP / SFTP 走内置 rclone + WinFsp
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

function rclonePath() {
  const p = path.join(__dirname, '..', 'vendor', 'rclone', 'rclone.exe');
  return fs.existsSync(p) ? p : (process.resourcesPath ? path.join(process.resourcesPath, 'vendor', 'rclone', 'rclone.exe') : '');
}

function winfspInstalled() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WinFsp', 'bin', 'winfsp-x64.dll'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WinFsp', 'bin', 'winfsp-x64.dll'),
  ];
  return candidates.some((c) => fs.existsSync(c));
}

function normalizeDrive(d) {
  const s = String(d || '').trim().toUpperCase().replace(':', '');
  return /^[A-Z]$/.test(s) ? s + ':' : '';
}

function parseTarget(type, target) {
  let t = String(target || '').trim();
  if (!t) return null;
  if (type === 'webdav') {
    if (!/^https?:\/\//i.test(t)) t = 'http://' + t;
    try {
      const u = new URL(t);
      if (!/^https?:$/.test(u.protocol)) return null;
      return { url: u.toString(), host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') };
    } catch { return null; }
  }
  const m = /^(?:[a-z]+:\/\/)?([A-Za-z0-9._-]+)(?::(\d+))?/i.exec(t);
  if (!m) return null;
  return { host: m[1], port: m[2] || (type === 'sftp' ? '22' : '21') };
}

function parseSmbTarget(target) {
  const m = /^\\\\([A-Za-z0-9._-]+)\\([^\\:*?"<>|]+)$/.exec(String(target || '').trim());
  return m ? { host: m[1], share: m[2] } : null;
}

function safeArg(v) {
  const s = String(v || '');
  // net.exe 把以 / 或 - 开头的参数解析为开关
  if (!s || /^[\/-]/.test(s) || /[\r\n]/.test(s)) return '';
  return s;
}

class MountManager {
  constructor({ log, onChange } = {}) {
    this.log = log || (() => {});
    this.onChange = onChange || (() => {});
    this.procs = new Map(); // id -> child process
    this.mounted = new Map(); // id -> {drive, at}
    this.inflight = new Map(); // id -> Promise
  }

  hasRclone() { return !!rclonePath(); }
  hasWinFsp() { return winfspInstalled(); }
  isMounted(id) { return this.mounted.has(id); }

  async obscure(pass) {
    if (!pass) return '';
    const exe = rclonePath();
    if (!exe) return '';
    return new Promise((resolve) => {
      execFile(exe, ['obscure', String(pass)], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
        resolve(err ? '' : stdout.trim());
      });
    });
  }

  mount(m) {
    if (this.inflight.has(m.id)) return this.inflight.get(m.id);
    const p = this._mount(m).finally(() => this.inflight.delete(m.id));
    this.inflight.set(m.id, p);
    return p;
  }

  async _mount(m) {
    if (!m || !m.type || !m.target) return { ok: false, message: '缺少协议或地址' };
    const drive = normalizeDrive(m.drive);
    if (!drive) return { ok: false, message: '盘符无效' };
    if (this.mounted.has(m.id)) return { ok: true, message: '已挂载' };
    if (fs.existsSync(drive + '\\')) return { ok: false, message: `盘符 ${drive} 已存在` };

    if (m.type === 'smb') {
      if (!parseSmbTarget(m.target)) return { ok: false, message: 'SMB 地址应为 \\\\主机\\共享名' };
      const user = safeArg(m.user);
      const pass = safeArg(m.pass);
      if ((m.user && !user) || (m.pass && !pass)) return { ok: false, message: '账号或密码格式无效' };
      const args = ['use', drive, m.target, '/persistent:no'];
      if (user) args.splice(3, 0, pass || '', '/user:' + user);
      const res = await this.run('net', args);
      if (res.code === 0) {
        this.mounted.set(m.id, { drive, at: Date.now() });
        this.onChange();
        return { ok: true, message: `${drive} 已挂载` };
      }
      return { ok: false, message: res.err || 'net use 失败' };
    }

    const exe = rclonePath();
    if (!exe) return { ok: false, message: '未找到内置 rclone.exe' };
    if (!winfspInstalled()) return { ok: false, message: '未安装 WinFsp' };
    const parsed = parseTarget(m.type, m.target);
    if (!parsed) return { ok: false, message: '地址格式不正确' };

    // 用临时 rclone.conf 传参，避免连接串参数注入与密码出现在命令行
    const section = 'cpp' + crypto.randomBytes(4).toString('hex');
    const obscured = await this.obscure(m.pass);
    const confLines = [`[${section}]`, `type = ${m.type}`];
    if (m.type === 'webdav') {
      confLines.push(`url = ${parsed.url}`, 'vendor = other');
    } else {
      confLines.push(`host = ${parsed.host}`, `port = ${parsed.port}`);
    }
    if (m.user) confLines.push(`user = ${m.user.replace(/[\r\n]/g, '')}`);
    if (obscured) confLines.push(`pass = ${obscured}`);
    const confDir = path.join(os.tmpdir(), 'cppnext-rclone');
    await fsp.mkdir(confDir, { recursive: true });
    const confFile = path.join(confDir, section + '.conf');
    try { await fsp.writeFile(confFile, confLines.join('\n') + '\n', { mode: 0o600 }); } catch { /* ignore */ }

    const cacheDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'CopyPartyNext', 'vfs');
    await fsp.mkdir(cacheDir, { recursive: true });
    const args = [
      'mount', section + ':' + (m.type === 'webdav' ? '' : '/'), drive,
      '--config', confFile,
      '--vfs-cache-mode', 'writes',
      '--vfs-cache-max-size', '2G',
      '--dir-cache-time', '10s',
      '--volname', String(m.name || 'CopyParty').replace(/[\r\n]/g, '').slice(0, 40),
      '--cache-dir', cacheDir,
    ];
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => { errText += d.toString(); if (errText.length > 4000) errText = errText.slice(-4000); });
    child.on('error', (e) => {
      this.procs.delete(m.id);
      this.mounted.delete(m.id);
      this.log(`mount ${m.name || m.id} spawn error: ${e.message}`);
      this.onChange();
    });
    child.on('exit', (code) => {
      if (this.procs.get(m.id) === child) {
        this.procs.delete(m.id);
        this.mounted.delete(m.id);
        this.log(`mount ${m.name || m.id} exited code=${code} ${errText.trim().split(/\r?\n/).slice(-1)[0] || ''}`);
        this.onChange();
      }
      setTimeout(() => fsp.rm(confFile, { force: true }).catch(() => {}), 2000);
    });
    this.procs.set(m.id, child);

    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (!this.procs.has(m.id)) {
        return { ok: false, message: errText.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'rclone 启动失败' };
      }
      if (fs.existsSync(drive + '\\')) break;
    }
    if (!fs.existsSync(drive + '\\')) {
      try { child.kill(); } catch { /* ignore */ }
      this.procs.delete(m.id);
      return { ok: false, message: errText.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '挂载超时' };
    }
    this.mounted.set(m.id, { drive, at: Date.now() });
    this.onChange();
    return { ok: true, message: `${drive} 已挂载` };
  }

  async unmount(m) {
    const id = m && m.id;
    if (!id) return { ok: false, message: '无效的挂载项' };
    const child = this.procs.get(id);
    if (child) {
      try { child.kill(); } catch { /* ignore */ }
      this.procs.delete(id);
    }
    const drive = normalizeDrive(m.drive);
    if (drive) await this.run('net', ['use', drive, '/delete', '/y']);
    this.mounted.delete(id);
    this.onChange();
    return { ok: true, message: '已卸载' };
  }

  async unmountAll() {
    const jobs = [];
    for (const child of this.procs.values()) {
      try { child.kill(); } catch { /* ignore */ }
      jobs.push(new Promise((r) => setTimeout(r, 300)));
    }
    this.procs.clear();
    for (const [, info] of this.mounted) {
      jobs.push(this.run('net', ['use', info.drive, '/delete', '/y']));
    }
    this.mounted.clear();
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 5000))]);
    this.onChange();
  }

  run(exe, args) {
    return new Promise((resolve) => {
      execFile(exe, args, { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
        const text = ((stderr || '') + (stdout || '')).trim();
        resolve({ code: err ? (err.code || 1) : 0, err: text.split(/\r?\n/).filter(Boolean).slice(-1)[0] || (err ? err.message : '') });
      });
    });
  }
}

module.exports = { MountManager, rclonePath, winfspInstalled, normalizeDrive };
