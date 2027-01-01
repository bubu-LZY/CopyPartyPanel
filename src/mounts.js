'use strict';
// 盘符挂载：SMB 走 Windows 原生 net use，WebDAV / FTP / SFTP 走内置 rclone + WinFsp
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

function rclonePath() {
  const p = path.join(__dirname, '..', 'vendor', 'rclone', 'rclone.exe');
  return fs.existsSync(p) ? p : '';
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
    try { const u = new URL(t); return { url: u.toString(), host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') }; } catch { return null; }
  }
  // ftp / sftp: host[:port] or ftp://host:port/
  const m = /^(?:[a-z]+:\/\/)?([^/:]+)(?::(\d+))?/i.exec(t);
  if (!m) return null;
  const host = m[1];
  const port = m[2] || (type === 'sftp' ? '22' : '21');
  return { host, port };
}

class MountManager {
  constructor({ log } = {}) {
    this.log = log || (() => {});
    this.procs = new Map(); // id -> child process
    this.mounted = new Map(); // id -> {drive, at}
    this.obscured = new Map();
  }

  hasRclone() { return !!rclonePath(); }
  hasWinFsp() { return winfspInstalled(); }

  obscure(pass) {
    if (!pass) return '';
    if (this.obscured.has(pass)) return this.obscured.get(pass);
    const exe = rclonePath();
    if (!exe) return '';
    try {
      const out = require('child_process').execFileSync(exe, ['obscure', pass], { encoding: 'utf8', timeout: 8000 }).trim();
      this.obscured.set(pass, out);
      return out;
    } catch {
      return '';
    }
  }

  isMounted(id) { return this.mounted.has(id); }

  async mount(m) {
    if (!m || !m.type || !m.target) return { ok: false, message: '缺少协议或地址' };
    const drive = normalizeDrive(m.drive);
    if (!drive) return { ok: false, message: '盘符无效（应为单个字母，如 Z）' };
    if (this.mounted.has(m.id)) return { ok: true, message: '已挂载' };

    if (m.type === 'smb') {
      const target = /^\\\\/.test(m.target) ? m.target : '\\\\' + m.target.replace(/^smb:\/\//i, '').replace(/\//g, '\\');
      const args = ['use', drive, target, '/persistent:no'];
      if (m.user) args.push(m.user.includes('\\') ? m.user : m.user, m.pass || '');
      const res = await this.run('net', args);
      if (res.code === 0) {
        this.mounted.set(m.id, { drive, at: Date.now() });
        return { ok: true, message: `${drive} 已挂载 ${target}` };
      }
      return { ok: false, message: res.err || 'net use 失败' };
    }

    // webdav / ftp / sftp → rclone mount
    const exe = rclonePath();
    if (!exe) return { ok: false, message: '未找到内置 rclone.exe（vendor/rclone/rclone.exe）' };
    if (!winfspInstalled()) return { ok: false, message: '未安装 WinFsp 磁盘挂载驱动' };
    const parsed = parseTarget(m.type, m.target);
    if (!parsed) return { ok: false, message: '地址格式不正确' };

    let remote;
    const user = m.user || '';
    const pass = m.pass ? this.obscure(m.pass) : '';
    if (m.type === 'webdav') {
      remote = `:webdav,url='${parsed.url.replace(/'/g, "\\'")}',vendor=other` + (user ? `,user='${user}'` : '') + (pass ? `,pass='${pass}'` : '') + ':';
    } else if (m.type === 'ftp') {
      remote = `:ftp,host='${parsed.host}',port='${parsed.port}'` + (user ? `,user='${user}'` : '') + (pass ? `,pass='${pass}'` : '') + ':';
    } else {
      remote = `:sftp,host='${parsed.host}',port='${parsed.port}'` + (user ? `,user='${user}'` : '') + (pass ? `,pass='${pass}'` : '') + ':';
    }

    const cacheDir = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'CopyPartyNext', 'vfs');
    fs.mkdirSync(cacheDir, { recursive: true });
    const args = ['mount', remote, drive, '--vfs-cache-mode', 'writes', '--dir-cache-time', '10s', '--volname', m.name || 'CopyParty', '--cache-dir', cacheDir];
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => { errText += d.toString(); if (errText.length > 4000) errText = errText.slice(-4000); });
    child.on('exit', (code) => {
      if (this.procs.get(m.id) === child) {
        this.procs.delete(m.id);
        this.mounted.delete(m.id);
        this.log(`mount ${m.name || m.id} exited code=${code} ${errText.trim().split(/\r?\n/).slice(-1)[0] || ''}`);
      }
    });
    this.procs.set(m.id, child);

    // 等 2 秒看进程是否还活着、盘符是否出现
    for (let i = 0; i < 20; i++) {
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
    return { ok: true, message: `${drive} 已挂载 ${m.target}` };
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
    return { ok: true, message: '已卸载' };
  }

  async unmountAll() {
    for (const id of [...this.procs.keys()]) {
      const child = this.procs.get(id);
      try { child.kill(); } catch { /* ignore */ }
      this.procs.delete(id);
    }
    for (const [id, info] of [...this.mounted.entries()]) {
      await this.run('net', ['use', info.drive, '/delete', '/y']);
      this.mounted.delete(id);
    }
  }

  run(exe, args) {
    return new Promise((resolve) => {
      execFile(exe, args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
        const text = ((stderr || '') + (stdout || '')).trim();
        resolve({ code: err ? (err.code || 1) : 0, err: text.split(/\r?\n/).filter(Boolean).slice(-1)[0] || (err ? err.message : '') });
      });
    });
  }
}

module.exports = { MountManager, rclonePath, winfspInstalled, normalizeDrive };
