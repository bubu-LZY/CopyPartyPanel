'use strict';
const fs = require('fs');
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
const MAX_LOG_SIZE = 2 * 1024 * 1024;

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

function genPass() {
  return crypto.randomBytes(9).toString('base64url');
}

function blankConfig() {
  return {
    version: 2,
    bindIps: [], // empty = listen on all interfaces
    ports: { web: 3923, ftp: 3921, sftp: 3922 },
    anonymous: false,
    users: [{ name: 'admin', pass: genPass() }],
    shares: [
      {
        id: 's1',
        name: 'CopyPartyShare',
        folder: defaultShareFolder(),
        enabled: true,
        perms: 'r',
        protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false },
        smbName: '',
        smbAnon: false,
        autoStart: true,
      },
    ],
  };
}

function validPort(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function normalizePorts(raw) {
  const def = { web: 3923, ftp: 3921, sftp: 3922 };
  const out = {
    web: validPort(raw && raw.web, def.web),
    ftp: validPort(raw && raw.ftp, def.ftp),
    sftp: validPort(raw && raw.sftp, def.sftp),
  };
  const seen = new Set();
  for (const k of ['web', 'ftp', 'sftp']) {
    if (seen.has(out[k])) out[k] = def[k] + ['web', 'ftp', 'sftp'].indexOf(k);
    seen.add(out[k]);
  }
  return out;
}

function normalizeShare(s, taken, takenIds) {
  if (!s || typeof s !== 'object') return null;
  const folder = String(s.folder || '').trim();
  let name = String(s.name || '').trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '-');
  if (!name) name = path.basename(folder) || 'share';
  let candidate = name;
  let i = 2;
  while (taken.has(candidate.toLowerCase())) candidate = `${name}-${i++}`;
  taken.add(candidate.toLowerCase());
  let id = String(s.id || '').trim() || crypto.randomBytes(5).toString('hex');
  while (takenIds.has(id)) id = crypto.randomBytes(5).toString('hex');
  takenIds.add(id);
  return {
    id,
    name: candidate,
    folder,
    enabled: !!s.enabled && !!folder,
    perms: String(s.perms || 'r').split('').filter((c) => 'rwmd'.includes(c)).filter((c, idx, a) => a.indexOf(c) === idx).join('') || 'r',
    protocols: {
      http: s.protocols ? s.protocols.http === true : true,
      webdav: s.protocols ? s.protocols.webdav === true : true,
      ftp: !!(s.protocols && s.protocols.ftp),
      sftp: !!(s.protocols && s.protocols.sftp),
      smb: !!(s.protocols && s.protocols.smb),
    },
    smbName: String(s.smbName || '').trim(),
    smbAnon: s.smbAnon === true,
    autoStart: s.autoStart !== false,
  };
}

function normalizeConfig(raw) {
  const base = blankConfig();
  const cfg = { ...base, ...(raw || {}) };
  cfg.ports = normalizePorts(raw && raw.ports);
  const validIps = new Set((function () {
    const out = [];
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) if (a.family === 'IPv4') out.push(a.address);
    }
    out.push('127.0.0.1');
    return out;
  })());
  cfg.bindIps = Array.isArray(raw && raw.bindIps)
    ? [...new Set(raw.bindIps.filter((x) => typeof x === 'string' && validIps.has(x.trim())).map((x) => x.trim()))]
    : [];
  cfg.anonymous = raw && raw.anonymous === true;
  cfg.users = Array.isArray(raw && raw.users)
    ? raw.users
        .filter((u) => u && typeof u.name === 'string' && u.name.trim() && typeof u.pass === 'string' && u.pass.length)
        .map((u) => ({ name: u.name.trim(), pass: String(u.pass) }))
    : [];
  const taken = new Set();
  const takenIds = new Set();
  const rawShares = Array.isArray(raw && raw.shares) ? raw.shares : base.shares;
  cfg.shares = rawShares.map((s) => normalizeShare(s, taken, takenIds)).filter(Boolean);
  const rawMcp = (raw && raw.mcp) || {};
  cfg.mcp = {
    enabled: rawMcp.enabled === true,
    token: typeof rawMcp.token === 'string' && rawMcp.token.length >= 24 ? rawMcp.token : newToken(),
  };
  const takenMountIds = new Set();
  const takenDrives = new Set();
  cfg.mounts = (Array.isArray(raw && raw.mounts) ? raw.mounts : [])
    .filter((m) => m && m.type && m.target)
    .slice(0, 16)
    .map((m) => {
      let id = String(m.id || '').trim() || 'm' + crypto.randomBytes(4).toString('hex');
      while (takenMountIds.has(id)) id = 'm' + crypto.randomBytes(4).toString('hex');
      takenMountIds.add(id);
      let drive = String(m.drive || '').toUpperCase().replace(':', '');
      if (!/^[A-Z]$/.test(drive) || takenDrives.has(drive)) drive = '';
      if (drive) takenDrives.add(drive);
      return {
        id,
        name: String(m.name || '').trim() || String(m.type).toUpperCase() + ' 挂载',
        type: ['webdav', 'ftp', 'sftp', 'smb'].includes(m.type) ? m.type : 'webdav',
        target: String(m.target || '').trim(),
        user: String(m.user || ''),
        pass: String(m.pass || ''),
        drive,
        enabled: m.enabled === true,
        autoStart: m.autoStart !== false,
      };
    });
  return cfg;
}

class Service {
  constructor(opts = {}) {
    this.logFile = path.join(dataDir(), 'panel.log');
    this.logs = [];
    this.state = { running: false, error: '', startedAt: 0, endpoints: [], smb: [] };
    this.servers = [];
    this.smbServers = [];
    this.cfg = this.loadConfig();
    this.onChange = opts.onChange || (() => {});
    this.hostKey = null;
    this._op = Promise.resolve();
    this.autostartProvider = null;
    this.mounts = new MountManager({
      log: (m) => this.log(m),
      onChange: () => this.onChange(this.getStatus()),
    });
    this.mcp = createMcp(this);
  }

  log(msg) {
    const line = `${new Date().toISOString()} ${String(msg).replace(/[\r\n]+/g, ' ').slice(0, 800)}`;
    this.logs.push(line);
    if (this.logs.length > 500) this.logs.shift();
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > MAX_LOG_SIZE) {
        fs.renameSync(this.logFile, this.logFile + '.1');
      }
      fs.appendFileSync(this.logFile, line + '\n');
    } catch { /* ignore */ }
  }

  /** 串行化启停操作，避免 start/stop 并发导致状态与监听不一致 */
  enqueue(fn) {
    const next = this._op.then(fn, fn);
    this._op = next.catch(() => {});
    return next;
  }

  loadConfig() {
    const p = path.join(dataDir(), 'config.json');
    const bak = p + '.bak';
    try {
      if (fs.existsSync(p)) {
        try {
          return normalizeConfig(JSON.parse(fs.readFileSync(p, 'utf8')));
        } catch (e) {
          if (fs.existsSync(bak)) {
            const cfg = normalizeConfig(JSON.parse(fs.readFileSync(bak, 'utf8')));
            this.state.error = '配置损坏，已从备份恢复';
            this.log('config damaged (' + e.message + '), restored from backup');
            return cfg;
          }
          this.state.error = '配置损坏，已使用安全默认配置（拒绝所有访问）';
          this.log('config damaged: ' + e.message);
          return { ...blankConfig(), anonymous: false, users: [], shares: [] };
        }
      }
      const migrated = this.migrateLegacyConfig();
      if (migrated) {
        this.writeConfigFile(migrated);
        this.log('migrated config from 1.x (%APPDATA%\\CopyPartyPanel)');
        return migrated;
      }
    } catch (e) { this.log('config load failed: ' + e.message); }
    return normalizeConfig(blankConfig());
  }

  /** 1.x（Python + copyparty）的 config.json 迁移：只读旧字段 permissions / web，权限只降不升 */
  migrateLegacyConfig() {
    try {
      const oldPath = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CopyPartyPanel', 'config.json');
      if (!fs.existsSync(oldPath)) return null;
      const old = JSON.parse(fs.readFileSync(oldPath, 'utf8'));
      const prot = old.protocols || {};
      const ports = old.ports || {};
      if (!Array.isArray(old.shares) || !old.shares.length) return null;
      const shares = old.shares.map((s, i) => {
        const folder = String(s.folder || '');
        const base = path.basename(folder.replace(/[\\/]+$/, ''));
        const fromFolder = base && !/^[A-Za-z]:$/.test(base) ? base : '';
        const fromSmb = String(s.smb_name || '').replace(/^CopyParty-?/i, '');
        const rawPerms = Array.isArray(s.permissions) ? s.permissions : (Array.isArray(s.perms) ? s.perms : ['r']);
        const perms = rawPerms.map(String).filter((p) => 'rwmd'.includes(p)).join('') || 'r';
        return {
          id: 'm' + i,
          name: fromFolder || fromSmb || 'share' + (i + 1),
          folder,
          enabled: s.enabled !== false && !!folder,
          perms,
          protocols: {
            http: prot.http === true || prot.https === true,
            webdav: prot.webdav === true,
            ftp: prot.ftp === true,
            sftp: false,
            smb: prot.smb === true && s.smb !== false,
          },
          smbName: s.smb_name || '',
          smbAnon: false,
          autoStart: s.enabled !== false,
        };
      });
      const user = String(old.ftp_user || 'admin').trim() || 'admin';
      const pass = String(old.ftp_password || old.password || '').trim() || genPass();
      return normalizeConfig({
        bindIps: [old.bind_ip, old.bind_ip_overlay].filter(Boolean),
        ports: { web: ports.web || 3923, ftp: ports.ftp || 3921, sftp: 3922 },
        anonymous: false,
        users: [{ name: user, pass }],
        shares,
        mcp: { enabled: true, token: newToken() },
      });
    } catch {
      return null;
    }
  }

  writeConfigFile(cfg) {
    const p = path.join(dataDir(), 'config.json');
    const tmp = p + '.tmp';
    if (fs.existsSync(p)) {
      try { fs.copyFileSync(p, p + '.bak'); } catch { /* ignore */ }
    }
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  }

  saveConfig(cfg) {
    const prev = this.cfg;
    const incoming = cfg && typeof cfg === 'object' ? {
      ...cfg,
      users: (cfg.users || []).map((u) => ({ ...u, pass: u.pass === '******' ? ((prev.users || []).find((x) => x.name === u.name) || {}).pass || '' : u.pass })),
      mounts: (cfg.mounts || []).map((m) => ({ ...m, pass: m.pass === '******' ? ((prev.mounts || []).find((x) => x.id === m.id) || {}).pass || '' : m.pass })),
    } : cfg;
    const next = normalizeConfig(incoming);
    this.writeConfigFile(next);
    this.cfg = next;
    return next;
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
    if (cfg.anonymous) return true;
    if (!cfg.users.length) return false;
    const h = req.headers && req.headers.authorization;
    if (!h || !/^Basic /i.test(h)) return false;
    let decoded = '';
    try { decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8'); } catch { return false; }
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    const uh = crypto.createHash('sha256').update(user).digest();
    const ph = crypto.createHash('sha256').update(pass).digest();
    return cfg.users.some((u) => {
      const un = crypto.createHash('sha256').update(u.name).digest();
      const up = crypto.createHash('sha256').update(u.pass).digest();
      return crypto.timingSafeEqual(uh, un) && crypto.timingSafeEqual(ph, up);
    });
  }

  checkUserPassword(user, pass) {
    if (this.cfg.anonymous) return true;
    if (!this.cfg.users.length) return false;
    const uh = crypto.createHash('sha256').update(String(user || '')).digest();
    const ph = crypto.createHash('sha256').update(String(pass || '')).digest();
    return this.cfg.users.some((u) => {
      const un = crypto.createHash('sha256').update(u.name).digest();
      const up = crypto.createHash('sha256').update(u.pass).digest();
      return crypto.timingSafeEqual(uh, un) && crypto.timingSafeEqual(ph, up);
    });
  }

  ensureHostKey() {
    if (this.hostKey) return this.hostKey;
    const keys = [];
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

  /** 输出给界面/MCP 的状态：密码打码，避免明文外泄 */
  getStatus() {
    const cfg = this.cfg;
    return {
      running: this.state.running,
      error: this.state.error,
      startedAt: this.state.startedAt,
      endpoints: this.state.endpoints,
      smb: this.state.smb,
      config: {
        ...cfg,
        users: (cfg.users || []).map((u) => ({ name: u.name, pass: u.pass ? '******' : '' })),
        mounts: (cfg.mounts || []).map((m) => ({ ...m, pass: m.pass ? '******' : '' })),
      },
      nics: this.listNics(),
      logs: this.logs.slice(-80),
      dataDir: dataDir(),
      mounts: (cfg.mounts || []).map((m) => ({ ...m, pass: m.pass ? '******' : '', mounted: this.mounts.isMounted(m.id) })),
      mountTools: { rclone: this.mounts.hasRclone(), winfsp: this.mounts.hasWinFsp() },
      mcp: {
        enabled: !!(cfg.mcp && cfg.mcp.enabled),
        token: (cfg.mcp && cfg.mcp.token) || '',
        endpoints: this.mcp.endpointList(),
        clientConfig: this.mcp.clientConfig(),
      },
    };
  }

  /** 内部使用：保留明文密码 */
  getRawConfig() { return this.cfg; }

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

  start(opts = {}) {
    return this.enqueue(() => this._start(opts));
  }

  async _start(opts = {}) {
    if (this.state.running) return this.getStatus();
    const cfg = this.cfg;
    const errors = [];
    const ips = cfg.bindIps.length ? cfg.bindIps : [];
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
      checkUserPassword: (u, p) => this.checkUserPassword(u, p),
      log: (m) => this.log(m),
      handleMcp: (req, res, pathname, body) => this.mcp.handleHttp(req, res, pathname, body),
      checkMcpAuth: (req) => this.mcp.authorized(req),
      sharedLocks: this.locks || (this.locks = new (require('./server/webdav-core').LockTable)()),
    };

    let upCount = 0;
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
          srv.listen(cfg.ports.web, ip, () => { upCount++; this.servers.push(srv); resolve(); });
        });
      }
    }

    if (shares.some((s) => s.protocols.ftp)) {
      const ftp = createFtpServer(ctx);
      this.servers.push(ftp);
      const err = await ftp.listen(ips, cfg.ports.ftp);
      if (err) errors.push(`FTP ${cfg.ports.ftp} 绑定失败：${err.code === 'EADDRINUSE' ? '端口被占用' : err.message}`);
      else upCount++;
    }

    if (shares.some((s) => s.protocols.sftp)) {
      const sftp = createSftpServer(ctx, this.ensureHostKey());
      this.servers.push(sftp);
      const err = await sftp.listen(ips, cfg.ports.sftp);
      if (err) errors.push(`SFTP ${cfg.ports.sftp} 绑定失败：${err.code === 'EADDRINUSE' ? '端口被占用' : err.message}`);
      else upCount++;
    }

    if (shares.some((s) => s.protocols.smb)) {
      this.smbServers = await this.syncSmb(shares.filter((s) => s.protocols.smb), errors);
      upCount += this.smbServers.length;
    }

    const ok = errors.length === 0 || (upCount > 0 && errors.every((e) => e.includes('绑定失败') || e.includes('SMB')));
    if (!ok) {
      await this.stop();
      this.setState({ running: false, error: errors.join('；') || '启动失败' });
      return this.getStatus();
    }
    this.log(`started: web=${needHttp ? cfg.ports.web : '-'} ftp=${cfg.ports.ftp} sftp=${cfg.ports.sftp} ips=${ips.join(',') || 'all'}`);
    this.setState({
      running: true,
      error: errors.join('；'),
      startedAt: Date.now(),
      endpoints: this.buildEndpoints(shares),
    });
    return this.getStatus();
  }

  async syncSmb(smbShares, errors) {
    const created = [];
    // 启动时先清理上次残留的本程序共享
    await this.cleanupLegacySmb();
    const winUsers = (this.cfg.users || [])
      .map((u) => String(u.name || '').trim())
      .filter((n) => /^[A-Za-z0-9._@-]+$/.test(n));
    for (const s of smbShares) {
      const name = (s.smbName || ('CopyParty-' + s.name)).replace(/[\\/:*?"<>|]/g, '-');
      const canWrite = /[wmd]/.test(s.perms);
      const grants = ['/grant:everyone,read'];
      if (canWrite && winUsers.length) {
        for (const u of winUsers.slice(0, 8)) grants.push(`/grant:${u},change`);
      }
      try {
        await new Promise((resolve, reject) => {
          execFile('net', ['share', `${name}=${s.folder}`, ...grants, '/remark:CopyParty'], { timeout: 8000 }, (err, stdout, stderr) => {
            if (err) reject(new Error((stderr || stdout || err.message).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || err.message));
            else resolve();
          });
        });
        created.push({ name, folder: s.folder, grants });
      } catch (e) {
        errors.push(`SMB ${name} 创建失败：${e.message}（需要管理员权限）`);
      }
    }
    return created;
  }

  cleanupLegacySmb() {
    return new Promise((resolve) => {
      execFile('net', ['share'], { timeout: 5000 }, (err, stdout) => {
        if (!err && stdout) {
          const lines = stdout.toString().split(/\r?\n/);
          for (const line of lines) {
            const m = /^([^\s]+)\s+/.exec(line.trim());
            if (m && /^CopyParty[- ]/i.test(m[1])) {
              execFile('net', ['share', m[1], '/delete', '/y'], { timeout: 5000 }, () => {});
            }
          }
        }
        resolve();
      });
    });
  }

  /** 配置变更后延时重启，避免杀掉当前正在处理的 /mcp 连接 */
  restartSoon() {
    this.restartPromise = this.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 150));
      if (this.state.running) { await this._stop(); await this._start(); }
    });
    return this.restartPromise;
  }

  stop() {
    return this.enqueue(() => this._stop());
  }

  async _stop() {
    const closing = [];
    for (const s of this.servers) {
      closing.push(new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try {
          if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
          else if (typeof s.close === 'function' && typeof s.closeAllConnections !== 'function' && s.activeSockets) {
            for (const sock of s.activeSockets) { try { sock.destroy(); } catch { /* ignore */ } }
          }
          if (typeof s.close === 'function') {
            s.close(finish);
            // ftp/sftp 的 close() 不接收回调，已主动销毁连接
            if (s.activeSockets) finish();
          } else finish();
        } catch { finish(); }
        setTimeout(finish, 3000);
      }));
    }
    await Promise.all(closing);
    this.servers = [];
    for (const s of this.smbServers) {
      await new Promise((r) => execFile('net', ['share', s.name, '/delete', '/y'], { timeout: 5000 }, () => r()));
    }
    this.smbServers = [];
    this.servedShares = null;
    this.setState({ running: false, endpoints: [], startedAt: 0, error: '' });
    this.log('stopped');
    return this.getStatus();
  }

  async mountAction(action, payload = {}) {
    const cfg = this.getRawConfig();
    if (action === 'mount') {
      const m = (cfg.mounts || []).find((x) => x.id === payload.id);
      if (!m) return { ok: false, message: '未找到挂载项' };
      const res = await this.mounts.mount(m);
      this.log(`mount ${m.name}: ${res.message}`);
      this.onChange(this.getStatus());
      return res;
    }
    if (action === 'unmount') {
      const m = (cfg.mounts || []).find((x) => x.id === payload.id);
      if (!m) return { ok: false, message: '未找到挂载项' };
      const res = await this.mounts.unmount(m);
      this.log(`unmount ${m.name}: ${res.message}`);
      this.onChange(this.getStatus());
      return res;
    }
    if (action === 'auto') {
      const out = [];
      for (const m of cfg.mounts || []) {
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
    await Promise.race([this.mounts.unmountAll(), new Promise((r) => setTimeout(r, 5000))]);
    this.onChange(this.getStatus());
  }
}

module.exports = { Service, dataDir, normalizeConfig, blankConfig, genPass };
