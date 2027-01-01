'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { createHttpServer } = require('./server/httpdav');
const { createFtpServer } = require('./server/ftpd');
const { createSftpServer } = require('./server/sftpd');
const { utils } = require('ssh2');
const { MountManager } = require('./mounts');
const { createMcp, newToken } = require('./mcp');

const APP_NAME = 'CopyPartyNext';

function dataDir() {
  const dir = process.env.CPP_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function defaultShareFolder() {
  const dir = path.join(os.homedir(), 'CopyPartyShare');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function blankConfig() {
  return {
    version: 1,
    bindIps: [], // empty = listen on all interfaces
    ports: { web: 3923, ftp: 3921, sftp: 3922 },
    anonymous: true,
    users: [],
    shares: [
      {
        id: 's1',
        name: 'CopyPartyShare',
        folder: defaultShareFolder(),
        enabled: true,
        perms: 'rwmd',
        protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false },
        smbName: '',
        smbAnon: false,
        autoStart: true,
      },
    ],
  };
}

function normalizeShare(s, taken) {
  const folder = String(s.folder || '').trim();
  let name = String(s.name || '').trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '-');
  if (!name) name = path.basename(folder) || 'share';
  let candidate = name;
  let i = 2;
  while (taken.has(candidate.toLowerCase())) candidate = `${name}-${i++}`;
  taken.add(candidate.toLowerCase());
  return {
    id: s.id || crypto.randomBytes(5).toString('hex'),
    name: candidate,
    folder,
    enabled: s.enabled !== false,
    perms: String(s.perms || 'rwmd').split('').filter((c) => 'rwmd'.includes(c)).filter((c, idx, a) => a.indexOf(c) === idx).join('') || 'r',
    protocols: {
      http: s.protocols ? s.protocols.http !== false : true,
      webdav: s.protocols ? s.protocols.webdav !== false : true,
      ftp: s.protocols ? s.protocols.ftp !== false : true,
      sftp: s.protocols ? s.protocols.sftp !== false : true,
      smb: !!(s.protocols && s.protocols.smb),
    },
    smbName: String(s.smbName || '').trim(),
    smbAnon: !!s.smbAnon,
    autoStart: s.autoStart !== false,
  };
}

function normalizeConfig(raw) {
  const base = blankConfig();
  const cfg = { ...base, ...(raw || {}) };
  cfg.ports = { ...base.ports, ...(raw && raw.ports ? raw.ports : {}) };
  cfg.bindIps = Array.isArray(cfg.bindIps) ? cfg.bindIps.filter((x) => typeof x === 'string') : [];
  cfg.anonymous = cfg.anonymous !== false;
  cfg.users = Array.isArray(cfg.users)
    ? cfg.users
        .filter((u) => u && u.name)
        .map((u) => ({ name: String(u.name).trim(), pass: String(u.pass || '') }))
    : [];
  const taken = new Set();
  const shares = Array.isArray(raw && raw.shares) && raw.shares.length ? raw.shares : base.shares;
  cfg.shares = shares.map((s) => normalizeShare(s, taken));
  const rawMcp = (raw && raw.mcp) || {};
  cfg.mcp = { enabled: rawMcp.enabled !== false, token: String(rawMcp.token || '') || newToken() };
  cfg.mounts = (Array.isArray(raw && raw.mounts) ? raw.mounts : [])
    .filter((m) => m && m.type && m.target)
    .slice(0, 16)
    .map((m, i) => ({
      id: m.id || 'm' + crypto.randomBytes(4).toString('hex'),
      name: String(m.name || '').trim() || String(m.type).toUpperCase() + ' 挂载',
      type: ['webdav', 'ftp', 'sftp', 'smb'].includes(m.type) ? m.type : 'webdav',
      target: String(m.target || '').trim(),
      user: String(m.user || ''),
      pass: String(m.pass || ''),
      drive: String(m.drive || '').toUpperCase().replace(':', ''),
      enabled: m.enabled !== false,
      autoStart: m.autoStart !== false,
    }));
  return cfg;
}

class Service {
  constructor(opts = {}) {
    this.logFile = path.join(dataDir(), 'panel.log');
    this.logs = [];
    this.state = { running: false, error: '', startedAt: 0, endpoints: [], active: { web: null, ftp: null, sftp: null }, smb: [] };
    this.servers = [];
    this.smbServers = [];
    this.cfg = this.loadConfig();
    this.onChange = opts.onChange || (() => {});
    this.hostKey = null;
    this.mounts = new MountManager({ log: (m) => this.log(m) });
    this.mcp = createMcp(this);
  }

  log(msg) {
    const line = `${new Date().toISOString()} ${msg}`;
    this.logs.push(line);
    if (this.logs.length > 500) this.logs.shift();
    try { fs.appendFileSync(this.logFile, line + '\n'); } catch { /* ignore */ }
  }

  loadConfig() {
    try {
      const p = path.join(dataDir(), 'config.json');
      if (fs.existsSync(p)) return normalizeConfig(JSON.parse(fs.readFileSync(p, 'utf8')));
      const migrated = this.migrateLegacyConfig();
      if (migrated) {
        fs.writeFileSync(p, JSON.stringify(migrated, null, 2), 'utf8');
        this.log('migrated config from 1.x (%APPDATA%\\CopyPartyPanel)');
        return migrated;
      }
    } catch (e) { this.log('config load failed: ' + e.message); }
    return normalizeConfig(blankConfig());
  }

  /** 1.x（Python + copyparty）的 config.json 迁移：保留共享目录、权限、协议与端口。 */
  migrateLegacyConfig() {
    try {
      const oldPath = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CopyPartyPanel', 'config.json');
      if (!fs.existsSync(oldPath)) return null;
      const old = JSON.parse(fs.readFileSync(oldPath, 'utf8'));
      const prot = old.protocols || {};
      const ports = old.ports || {};
      const shares = (old.shares || []).map((s, i) => {
        const folder = String(s.folder || '');
        const base = path.basename(folder.replace(/[\\/]+$/, ''));
        const fromFolder = base && !/^[A-Za-z]:$/.test(base) ? base : '';
        const fromSmb = String(s.smb_name || '').replace(/^CopyParty-?/i, '');
        return {
        id: s.id || 'm' + i,
        name: fromFolder || fromSmb || 'share' + (i + 1),
        folder: s.folder,
        enabled: s.enabled !== false,
        perms: Array.isArray(s.perms) ? s.perms.join('') : String(s.perms || 'rwmd'),
        protocols: {
          http: prot.http !== false || prot.https === true,
          webdav: prot.webdav !== false,
          ftp: !!prot.ftp,
          sftp: false,
          smb: !!prot.smb && s.smb !== false,
        },
        smbName: s.smb_name || '',
        smbAnon: !!s.smb_anonymous,
        autoStart: true,
        };
      });
      if (!shares.length) return null;
      return normalizeConfig({
        bindIps: [old.bind_ip, old.bind_ip_overlay].filter(Boolean),
        ports: { web: ports.web || 3923, ftp: ports.ftp || 3921, sftp: 3922 },
        anonymous: !old.password,
        users: old.ftp_user ? [{ name: old.ftp_user, pass: old.ftp_password || '' }] : [],
        shares,
      });
    } catch {
      return null;
    }
  }

  saveConfig(cfg) {
    this.cfg = normalizeConfig(cfg);
    fs.writeFileSync(path.join(dataDir(), 'config.json'), JSON.stringify(this.cfg, null, 2), 'utf8');
    return this.cfg;
  }

  listNics() {
    const ifs = os.networkInterfaces();
    const out = [];
    for (const [name, addrs] of Object.entries(ifs)) {
      for (const a of addrs || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        if (String(a.address).startsWith('169.254.')) continue;
        out.push({ name, address: a.address, mac: a.mac, cidr: a.cidr || '' });
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  checkAuth(req) {
    const cfg = this.cfg;
    if (cfg.anonymous || !cfg.users.length) return true;
    const h = req.headers && req.headers.authorization;
    if (!h || !/^Basic /i.test(h)) return false;
    let decoded = '';
    try { decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8'); } catch { return false; }
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    return cfg.users.some((u) => u.name === user && u.pass === pass);
  }

  ensureHostKey() {
    if (this.hostKey) return this.hostKey;
    const keys = [];
    // RSA first: older libssh2 / WinCNG clients cannot do ssh-ed25519
    const rsaPath = path.join(dataDir(), 'sftp_rsa_key');
    if (!fs.existsSync(rsaPath)) {
      fs.writeFileSync(rsaPath, utils.generateKeyPairSync('rsa', { bits: 2048 }).private, { mode: 0o600 });
    }
    keys.push(fs.readFileSync(rsaPath, 'utf8'));
    const edPath = path.join(dataDir(), 'sftp_host_key');
    if (!fs.existsSync(edPath)) {
      fs.writeFileSync(edPath, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
    }
    keys.push(fs.readFileSync(edPath, 'utf8'));
    this.hostKey = keys;
    return this.hostKey;
  }

  setState(patch) {
    Object.assign(this.state, patch);
    this.onChange(this.getStatus());
  }

  getStatus() {
    const cfg = this.cfg;
    return {
      running: this.state.running,
      error: this.state.error,
      startedAt: this.state.startedAt,
      endpoints: this.state.endpoints,
      smb: this.state.smb,
      config: cfg,
      nics: this.listNics(),
      logs: this.logs.slice(-80),
      dataDir: dataDir(),
      mounts: (this.cfg.mounts || []).map((m) => ({ ...m, mounted: this.mounts.isMounted(m.id) })),
      mountTools: { rclone: this.mounts.hasRclone(), winfsp: this.mounts.hasWinFsp() },
      mcp: {
        enabled: !!(cfg.mcp && cfg.mcp.enabled),
        token: (cfg.mcp && cfg.mcp.token) || '',
        endpoints: this.mcp.endpointList(),
        clientConfig: this.mcp.clientConfig(),
      },
    };
  }

  buildEndpoints(servedShares) {
    const cfg = this.cfg;
    const ips = cfg.bindIps.length ? cfg.bindIps : this.listNics().map((n) => n.address);
    const eps = [];
    const shares = servedShares || this.servedShares || cfg.shares.filter((s) => s.enabled);
    for (const ip of ips) {
      for (const s of shares) {
        const p = s.protocols;
        if (p.http) eps.push({ kind: 'http', share: s.name, label: '网页浏览', url: `http://${ip}:${cfg.ports.web}/${encodeURIComponent(s.name)}/` });
        if (p.webdav) eps.push({ kind: 'webdav', share: s.name, label: 'WebDAV', url: `http://${ip}:${cfg.ports.web}/${encodeURIComponent(s.name)}/` });
        if (p.ftp) eps.push({ kind: 'ftp', share: s.name, label: 'FTP', url: `ftp://${ip}:${cfg.ports.ftp}/` });
        if (p.sftp) eps.push({ kind: 'sftp', share: s.name, label: 'SFTP', url: `sftp://${ip}:${cfg.ports.sftp}/` });
        if (p.smb && s.smbName) eps.push({ kind: 'smb', share: s.name, label: 'SMB', url: `smb://${ip}/${s.smbName}` });
      }
    }
    return eps;
  }

  async start(opts = {}) {
    if (this.state.running || this._starting) return this.getStatus();
    this._starting = true;
    try {
      return await this._start(opts);
    } finally {
      this._starting = false;
    }
  }

  async _start(opts = {}) {
    if (this.state.running) return this.getStatus();
    const cfg = this.cfg;
    const errors = [];
    const ips = cfg.bindIps.length ? cfg.bindIps : [];
    // opts.autoOnly：开机静默启动时只拉起勾选了「开机自动运行」的连接
    const shares = cfg.shares.filter((s) => s.enabled && (!opts.autoOnly || s.autoStart));
    if (!shares.length) {
      if (!opts.autoOnly) this.setState({ error: '没有启用的连接', running: false });
      return this.getStatus();
    }
    this.servedShares = shares;
    const servedCfg = { ...cfg, shares };
    const ctx = {
      getConfig: () => servedCfg,
      checkAuth: (req) => this.checkAuth(req),
      log: (m) => this.log(m),
      handleMcp: (req, res, pathname, body) => this.mcp.handleHttp(req, res, pathname, body),
    };

    // ---- HTTP + WebDAV ----
    let httpUp = false;
    const needHttp = shares.some((s) => s.protocols.http || s.protocols.webdav);
    if (needHttp) {
      const targets = ips.length ? ips : ['0.0.0.0'];
      for (const ip of targets) {
        await new Promise((resolve) => {
          const srv = createHttpServer(ctx);
          srv.once('error', (e) => {
            errors.push(`HTTP ${ip}:${cfg.ports.web} 绑定失败：${e.code === 'EADDRINUSE' ? '端口被占用' : e.message}`);
            resolve();
          });
          srv.listen(cfg.ports.web, ip, () => { httpUp = true; this.servers.push(srv); resolve(); });
        });
      }
    }

    // ---- FTP ----
    if (shares.some((s) => s.protocols.ftp)) {
      const ftp = createFtpServer(ctx);
      ftp.listen(ips, cfg.ports.ftp);
      this.servers.push(ftp);
    }

    // ---- SFTP ----
    if (shares.some((s) => s.protocols.sftp)) {
      const sftp = createSftpServer(ctx, this.ensureHostKey());
      sftp.listen(ips, cfg.ports.sftp);
      this.servers.push(sftp);
    }

    // ---- SMB (Windows native) ----
    if (shares.some((s) => s.protocols.smb)) {
      this.smbServers = await this.syncSmb(shares.filter((s) => s.protocols.smb), errors);
    }

    await new Promise((r) => setTimeout(r, 60));
    this.log(`started: web=${needHttp ? cfg.ports.web : '-'} ftp=${cfg.ports.ftp} sftp=${cfg.ports.sftp} ips=${ips.join(',') || 'all'}`);
    this.setState({
      running: httpUp || errors.length === 0,
      error: errors.join('；'),
      startedAt: Date.now(),
      endpoints: this.buildEndpoints(shares),
    });
    return this.getStatus();
  }

  async syncSmb(smbShares, errors) {
    const created = [];
    for (const s of smbShares) {
      const name = (s.smbName || ('CopyParty-' + s.name)).replace(/[\\/:*?"<>|]/g, '-');
      const grant = /[wmd]/.test(s.perms) ? 'change' : 'read';
      try {
        await new Promise((resolve, reject) => {
          execFile('net', ['share', `${name}=${s.folder}`, `/grant:everyone,${grant}`, '/remark:CopyParty'], (err, stdout, stderr) => {
            if (err) reject(new Error((stderr || stdout || err.message).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || err.message));
            else resolve();
          });
        });
        created.push({ name, folder: s.folder, grant });
      } catch (e) {
        errors.push(`SMB ${name} 创建失败：${e.message}（需要管理员权限）`);
      }
    }
    return created;
  }

  async stop() {
    for (const s of this.servers) { try { s.close(); } catch { /* ignore */ } }
    this.servers = [];
    for (const s of this.smbServers) {
      await new Promise((r) => execFile('net', ['share', s.name, '/delete', '/y'], () => r()));
    }
    this.smbServers = [];
    this.servedShares = null;
    this.setState({ running: false, endpoints: [], startedAt: 0, error: '' });
    this.log('stopped');
    return this.getStatus();
  }

  async mountAction(action, payload = {}) {
    if (action === 'mount') {
      const m = (this.cfg.mounts || []).find((x) => x.id === payload.id);
      if (!m) return { ok: false, message: '未找到挂载项' };
      const res = await this.mounts.mount(m);
      this.log(`mount ${m.name}: ${res.message}`);
      this.onChange(this.getStatus());
      return res;
    }
    if (action === 'unmount') {
      const m = (this.cfg.mounts || []).find((x) => x.id === payload.id);
      if (!m) return { ok: false, message: '未找到挂载项' };
      const res = await this.mounts.unmount(m);
      this.log(`unmount ${m.name}: ${res.message}`);
      this.onChange(this.getStatus());
      return res;
    }
    if (action === 'auto') {
      const out = [];
      for (const m of this.cfg.mounts || []) {
        if (!m.enabled || !m.autoStart) continue;
        const res = await this.mounts.mount(m);
        this.log(`automount ${m.name}: ${res.message}`);
        out.push(res);
      }
      this.onChange(this.getStatus());
      return { ok: true, message: `已自动挂载 ${out.filter((x) => x.ok).length} 项` };
    }
    return { ok: false, message: '未知操作' };
  }

  async unmountAll() {
    await this.mounts.unmountAll();
    this.onChange(this.getStatus());
  }
}

module.exports = { Service, dataDir, normalizeConfig };
