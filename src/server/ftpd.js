'use strict';
const net = require('net');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function pad(n, w) { return String(n).padStart(w, ' '); }
function unixMode(st) {
  const t = st.isDirectory() ? 'd' : '-';
  const r = (m) => (m & 4 ? 'r' : '-') + (m & 2 ? 'w' : '-') + (m & 1 ? 'x' : '-');
  const mode = st.mode || 0o644;
  return t + r((mode >> 6) & 7) + r((mode >> 3) & 7) + r(mode & 7);
}
function fmtDate(d) {
  const dd = new Date(d);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][dd.getMonth()];
  return `${mon} ${pad(dd.getDate(), 2)} ${pad(dd.getHours(), 2)}:${pad(dd.getMinutes(), 2)}`;
}
function listLine(name, st) {
  const size = st.isDirectory() ? 0 : st.size;
  return `${unixMode(st)} 1 owner group ${pad(size, 12)} ${fmtDate(st.mtime)} ${name}`;
}

function createFtpServer(ctx) {
  const { getConfig, checkAuth, log } = ctx;
  const servers = new Set();

  function shares() {
    return (getConfig().shares || []).filter((s) => s.enabled && s.protocols && s.protocols.ftp !== false);
  }

  // Returns { share, full, isRoot } or null
  function resolveFtp(segs) {
    if (segs.length === 0) return { share: null, full: null, isRoot: true, segs: [] };
    const share = shares().find((s) => s.name === segs[0]);
    if (!share) return null;
    const folder = path.resolve(share.folder);
    const full = path.join(folder, ...segs.slice(1));
    const rel = path.relative(folder, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return { share, full, isRoot: false, segs };
  }

  function handleConnection(socket, localIp) {
    const st = {
      authed: false,
      user: '',
      pendingUser: '',
      cwd: [],
      type: 'I',
      pasv: null,
      pasvPort: 0,
      dataSocket: null,
      renameFrom: null,
      restOffset: 0,
    };
    let buf = '';
    const reply = (code, text) => {
      try { socket.write(`${code} ${text}\r\n`); } catch { /* closed */ }
    };
    reply(220, 'CopyParty FTP server ready');

    function closePasv() {
      if (st.pasv) { try { st.pasv.close(); } catch { /* ignore */ } st.pasv = null; }
    }

    function openPasv(cb) {
      closePasv();
      const srv = net.createServer();
      st.pasv = srv;
      srv.on('connection', (c) => {
        c.on('error', () => { /* data connection reset by client */ });
        st.dataSocket = c;
        closePasv();
      });
      srv.on('error', (e) => { closePasv(); cb(e); });
      srv.listen(0, localIp, () => cb(null, srv.address().port));
    }

    function withData(cmd, fn) {
      const run = (c) => fn(c).catch((e) => log && log('ftp data error ' + e));
      if (st.dataSocket) {
        const c = st.dataSocket;
        st.dataSocket = null;
        return run(c);
      }
      if (!st.pasv) { reply(425, 'Use PASV first'); return; }
      // the data connection may arrive slightly after the command
      const timer = setTimeout(() => { if (!st.dataSocket) reply(425, 'Data connection timeout'); }, 10000);
      st.pasv.once('connection', (c) => {
        clearTimeout(timer);
        st.dataSocket = null;
        run(c);
      });
    }

    async function listEntries(t) {
      const out = [];
      if (t.isRoot) {
        for (const s of shares()) {
          out.push({ name: s.name, st: { isDirectory: () => true, size: 0, mtime: Date.now(), mode: 0o755 } });
        }
        return out;
      }
      const items = await fsp.readdir(t.full, { withFileTypes: true });
      for (const it of items) {
        if (it.name.startsWith('.')) continue;
        try {
          const s = await fsp.stat(path.join(t.full, it.name));
          out.push({ name: it.name, st: s });
        } catch { /* skip */ }
      }
      return out;
    }

    async function handle(line) {
      const sp = line.indexOf(' ');
      const cmd = (sp < 0 ? line : line.slice(0, sp)).trim().toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1).trim();

      if (cmd === 'QUIT') { reply(221, 'Bye'); socket.end(); return; }
      if (cmd === 'NOOP') { reply(200, 'OK'); return; }
      if (cmd === 'SYST') { reply(215, 'UNIX Type: L8'); return; }
      if (cmd === 'FEAT') {
        socket.write('211-Features:\r\n UTF8\r\n MLST size*;type*;modify*;\r\n MLSD\r\n SIZE\r\n MDTM\r\n REST STREAM\r\n TVFS\r\n EPSV\r\n PASV\r\n211 End\r\n');
        return;
      }
      if (cmd === 'OPTS') { reply(200, 'OK'); return; }
      if (cmd === 'AUTH') { reply(534, 'TLS not available'); return; }
      if (cmd === 'USER') {
        st.pendingUser = arg;
        const cfg = getConfig();
        if (cfg.anonymous || !(cfg.users || []).length) { st.authed = true; st.user = arg || 'anonymous'; reply(230, 'Login successful'); }
        else reply(331, 'Password required');
        return;
      }
      if (cmd === 'PASS') {
        if (st.authed) { reply(230, 'Already logged in'); return; }
        if (checkAuth({ headers: { authorization: 'Basic ' + Buffer.from(`${st.pendingUser}:${arg}`).toString('base64') } })) {
          st.authed = true; st.user = st.pendingUser; reply(230, 'Login successful');
        } else reply(530, 'Login incorrect');
        return;
      }
      if (cmd === 'ACCT') { reply(230, 'OK'); return; }
      if (!st.authed) { reply(530, 'Please login with USER and PASS'); return; }

      if (cmd === 'TYPE') { st.type = (arg[0] || 'I').toUpperCase(); reply(200, `Type set to ${st.type}`); return; }
      if (cmd === 'MODE' || cmd === 'STRU') { reply(200, 'OK'); return; }
      if (cmd === 'PWD' || cmd === 'XPWD') { reply(257, `"/${st.cwd.join('/')}" is current directory`); return; }
      if (cmd === 'CWD' || cmd === 'XCWD') {
        const target = arg === '/' ? [] : pathSegs(st.cwd, arg);
        const t = resolveFtp(target);
        if (!t) { reply(550, 'No such directory'); return; }
        if (!t.isRoot) {
          try { const s = await fsp.stat(t.full); if (!s.isDirectory()) { reply(550, 'Not a directory'); return; } }
          catch { reply(550, 'No such directory'); return; }
          if (!String(t.share.perms || '').includes('r')) { reply(550, 'Permission denied'); return; }
        }
        st.cwd = target; reply(250, 'Directory changed');
        return;
      }
      if (cmd === 'CDUP') { if (st.cwd.length) st.cwd.pop(); reply(250, 'OK'); return; }
      if (cmd === 'PASV' || cmd === 'EPSV') {
        openPasv((err, port) => {
          if (err) return reply(425, 'Cannot open passive port');
          if (cmd === 'EPSV') return reply(229, `Entering Extended Passive Mode (|||${port}|)`);
          const ip = localIp.split('.').join(',');
          reply(227, `Entering Passive Mode (${ip},${Math.floor(port / 256)},${port % 256})`);
        });
        return;
      }
      if (cmd === 'PORT' || cmd === 'EPRT') { reply(502, 'Active mode not supported, use PASV'); return; }
      if (cmd === 'REST') { st.restOffset = parseInt(arg, 10) || 0; reply(350, 'Restarting at ' + st.restOffset); return; }
      if (cmd === 'SIZE') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'No such file'); return; }
        try { const s = await fsp.stat(t.full); reply(213, String(s.size)); } catch { reply(550, 'No such file'); }
        return;
      }
      if (cmd === 'MDTM') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'No such file'); return; }
        try {
          const s = await fsp.stat(t.full);
          const d = new Date(s.mtime);
          const p = (n) => String(n).padStart(2, '0');
          reply(213, `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`);
        } catch { reply(550, 'No such file'); }
        return;
      }
      if (cmd === 'MLST' || cmd === 'MLSD') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t) { reply(550, 'No such directory'); return; }
        if (t.isRoot && cmd === 'MLST') { reply(550, 'Not a file'); return; }
        if (!t.isRoot && !String(t.share.perms || '').includes('r')) { reply(550, 'Permission denied'); return; }
        withData(cmd, async (c) => {
          let entries;
          if (t.isRoot) entries = await listEntries(t);
          else if (cmd === 'MLST') entries = [{ name: path.basename(t.full), st: await fsp.stat(t.full) }];
          else entries = await listEntries(t);
          reply(150, 'Opening data connection');
          for (const e of entries) {
            const typ = e.st.isDirectory() ? 'dir' : 'file';
            c.write(`type=${typ};size=${e.st.isDirectory() ? 0 : e.st.size};modify=${new Date(e.st.mtime).toISOString().replace(/[-:]/g, '').slice(0, 14)}; ${e.name}\r\n`);
          }
          c.end(() => reply(226, 'Transfer complete'));
        });
        return;
      }
      if (cmd === 'LIST' || cmd === 'NLST') {
        let argPath = arg;
        if (argPath.startsWith('-')) argPath = ''; // ignore ls flags
        const t = resolveFtp(pathSegs(st.cwd, argPath));
        if (!t) { reply(550, 'No such directory'); return; }
        if (!t.isRoot && !String(t.share.perms || '').includes('r')) { reply(550, 'Permission denied'); return; }
        withData(cmd, async (c) => {
          let entries = await listEntries(t);
          if (cmd === 'NLST') {
            reply(150, 'Opening data connection');
            c.end(entries.map((e) => e.name + '\r\n').join(''), () => reply(226, 'Transfer complete'));
            return;
          }
          reply(150, 'Opening data connection');
          c.end(entries.map((e) => listLine(e.name, e.st) + '\r\n').join(''), () => reply(226, 'Transfer complete'));
        });
        return;
      }
      if (cmd === 'RETR') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'No such file'); return; }
        if (!String(t.share.perms || '').includes('r')) { reply(550, 'Permission denied'); return; }
        let s;
        try { s = await fsp.stat(t.full); } catch { reply(550, 'No such file'); return; }
        if (s.isDirectory()) { reply(550, 'Is a directory'); return; }
        withData(cmd, async (c) => {
          reply(150, `Opening BINARY mode data connection for ${path.basename(t.full)} (${s.size} bytes)`);
          const rs = fs.createReadStream(t.full, { start: st.restOffset || 0 });
          st.restOffset = 0;
          rs.on('error', () => { c.destroy(); reply(426, 'Transfer aborted'); });
          rs.pipe(c);
          c.on('close', () => reply(226, 'Transfer complete'));
        });
        return;
      }
      if (cmd === 'STOR' || cmd === 'APPE') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'Bad path'); return; }
        if (!String(t.share.perms || '').includes('w')) { reply(550, 'Permission denied'); return; }
        withData(cmd, async (c) => {
          reply(150, 'Opening data connection');
          const flags = cmd === 'APPE' ? 'a' : (st.restOffset ? 'r+' : 'w');
          const ws = fs.createWriteStream(t.full, { flags: flags === 'r+' ? 'r+' : flags, start: flags === 'r+' ? st.restOffset : undefined });
          st.restOffset = 0;
          ws.on('error', () => { c.destroy(); reply(550, 'Write failed'); });
          c.pipe(ws);
          ws.on('finish', () => { c.end(); reply(226, 'Transfer complete'); });
        });
        return;
      }
      if (cmd === 'DELE') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'No such file'); return; }
        if (!String(t.share.perms || '').includes('d')) { reply(550, 'Permission denied'); return; }
        try { await fsp.unlink(t.full); reply(250, 'Deleted'); } catch { reply(550, 'Delete failed'); }
        return;
      }
      if (cmd === 'MKD' || cmd === 'XMKD') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'Bad path'); return; }
        if (!String(t.share.perms || '').includes('w')) { reply(550, 'Permission denied'); return; }
        try { await fsp.mkdir(t.full); reply(257, `"/${[...st.cwd, arg].join('/')}" created`); } catch { reply(550, 'Create directory failed'); }
        return;
      }
      if (cmd === 'RMD' || cmd === 'XRMD') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'Bad path'); return; }
        if (!String(t.share.perms || '').includes('d')) { reply(550, 'Permission denied'); return; }
        try { await fsp.rmdir(t.full); reply(250, 'Removed'); } catch { reply(550, 'Remove directory failed'); }
        return;
      }
      if (cmd === 'RNFR') {
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'No such file'); return; }
        if (!String(t.share.perms || '').includes('m')) { reply(550, 'Permission denied'); return; }
        try { await fsp.stat(t.full); st.renameFrom = t; reply(350, 'Ready for RNTO'); } catch { reply(550, 'No such file'); }
        return;
      }
      if (cmd === 'RNTO') {
        if (!st.renameFrom) { reply(503, 'RNFR first'); return; }
        const t = resolveFtp(pathSegs(st.cwd, arg));
        if (!t || t.isRoot) { reply(550, 'Bad path'); return; }
        if (!String(t.share.perms || '').includes('m')) { reply(550, 'Permission denied'); return; }
        try { await fsp.rename(st.renameFrom.full, t.full); st.renameFrom = null; reply(250, 'Renamed'); }
        catch { st.renameFrom = null; reply(550, 'Rename failed'); }
        return;
      }
      if (cmd === 'ABOR') { reply(226, 'Aborted'); return; }
      if (cmd === 'STAT') { reply(211, 'CopyParty FTP server'); return; }
      if (cmd === 'HELP') { reply(214, 'Commands: USER PASS PWD CWD CDUP TYPE PASV EPSV LIST NLST MLSD RETR STOR DELE MKD RMD RNFR RNTO SIZE MDTM QUIT'); return; }
      if (cmd === 'SITE') { reply(200, 'OK'); return; }
      reply(502, 'Command not implemented');
    }

    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) continue;
        handle(line).catch((e) => { log && log('ftp command error ' + e); reply(451, 'Internal error'); });
      }
    });
    socket.on('error', () => { /* client vanished */ });
    socket.on('close', closePasv);
  }

  function pathSegs(cwd, arg) {
    const parts = arg.replace(/\\/g, '/').split('/').filter((s) => s.length && s !== '.');
    const base = arg.startsWith('/') ? [] : [...cwd];
    for (const p of parts) {
      if (p === '..') base.pop();
      else base.push(p);
    }
    return base;
  }

  function listen(ips, port) {
    const targets = ips && ips.length ? ips : ['0.0.0.0'];
    for (const ip of targets) {
      const srv = net.createServer((s) => handleConnection(s, ip === '0.0.0.0' ? (s.localAddress || '127.0.0.1') : ip));
      srv.on('error', (e) => log && log(`ftp listen ${ip}:${port} failed: ${e.message}`));
      srv.listen(port, ip);
      servers.add(srv);
    }
  }

  function close() {
    for (const s of servers) { try { s.close(); } catch { /* ignore */ } }
    servers.clear();
  }

  return { listen, close };
}

module.exports = { createFtpServer };
