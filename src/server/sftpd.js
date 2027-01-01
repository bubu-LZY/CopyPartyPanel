'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Server, utils } = require('ssh2');
const { assertInside } = require('./webdav-core');

const STATUS = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4 };
const OPEN_MODE = { READ: 0x1, WRITE: 0x2, APPEND: 0x4, CREAT: 0x8, TRUNC: 0x10, EXCL: 0x20 };

function attrsOf(st) {
  return {
    mode: st.mode,
    uid: 0,
    gid: 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function longname(name, st) {
  const isDir = st.isDirectory();
  const size = isDir ? 0 : st.size;
  const d = new Date(st.mtimeMs);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  const p2 = (n) => String(n).padStart(2, '0');
  const date = `${mon} ${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return `${isDir ? 'drwxr-xr-x' : '-rw-r--r--'} 1 owner group ${String(size).padStart(12)} ${date} ${name}`;
}

function createSftpServer(ctx, hostKeys) {
  const { getConfig, checkAuth, checkUserPassword, log } = ctx;
  const servers = new Set();
  const clients = new Set();

  function shares() {
    return (getConfig().shares || []).filter((s) => s.enabled && s.protocols && s.protocols.sftp === true);
  }

  // virtual path (posix) -> { share, full, isRoot }
  function resolveSftp(vpath) {
    const segs = String(vpath || '/').replace(/\\/g, '/').split('/').filter(Boolean);
    if (segs.length === 0) return { share: null, full: null, isRoot: true, segs: [] };
    const share = shares().find((s) => s.name === segs[0]);
    if (!share) return null;
    const folder = path.resolve(share.folder);
    const full = path.join(folder, ...segs.slice(1));
    const rel = path.relative(folder, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return { share, full, isRoot: false, segs };
  }

  function joinV(base, p) {
    const raw = String(p || '').replace(/\\/g, '/');
    const parts = raw.split('/').filter((s) => s.length && s !== '.');
    const out = raw.startsWith('/') ? [] : String(base || '/').split('/').filter(Boolean);
    for (const s of parts) {
      if (s === '..') out.pop();
      else out.push(s);
    }
    return '/' + out.join('/');
  }

  function can(share, letter) {
    return share && String(share.perms || '').includes(letter);
  }

  function makeClientHandler() {
    return (client) => {
      clients.add(client);
      client.on('close', () => clients.delete(client));
      let authedUser = null;
      client.on('authentication', (actx) => {
        if (actx.method === 'password' || actx.method === 'keyboard-interactive') {
          const user = actx.username || 'anonymous';
          if (actx.method === 'password') {
            const ok = checkUserPassword ? checkUserPassword(user, actx.password || '') : checkAuth({ headers: { authorization: 'Basic ' + Buffer.from(`${user}:${actx.password || ''}`).toString('base64') } });
            if (ok) { authedUser = user; return actx.accept(); }
            return actx.reject();
          }
          return actx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
            const ok = checkUserPassword ? checkUserPassword(user, (answers && answers[0]) || '') : checkAuth({ headers: { authorization: 'Basic ' + Buffer.from(`${user}:${(answers && answers[0]) || ''}`).toString('base64') } });
            if (ok) { authedUser = user; return actx.accept(); }
            return actx.reject();
          });
        }
        return actx.reject();
      });
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('sftp', (acceptSftp) => {
            const sftp = acceptSftp();
            let nextHandle = 1;
            const handles = new Map(); // id -> {type:'file'|'dir', ...}
            const closeHandles = () => {
              for (const h of handles.values()) if (h.type === 'file') { try { h.fh.close().catch(() => {}); } catch { /* ignore */ } }
              handles.clear();
            };
            sftp.on('close', closeHandles);
            client.on('close', closeHandles);

            const newHandle = (obj) => {
              const id = nextHandle++;
              handles.set(id, obj);
              const b = Buffer.alloc(4);
              b.writeUInt32BE(id, 0);
              return b;
            };
            const getHandle = (buf) => {
              if (!buf || buf.length < 4) return null;
              return handles.get(buf.readUInt32BE(0)) || null;
            };

            const ok = (reqid) => sftp.status(reqid, STATUS.OK);
            const fail = (reqid, code) => sftp.status(reqid, code || STATUS.FAILURE);

            const guard = (reqid, fn) => {
              Promise.resolve().then(fn).catch((e) => {
                if (e && e.code === 'ENOENT') return fail(reqid, STATUS.NO_SUCH_FILE);
                if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return fail(reqid, STATUS.PERMISSION_DENIED);
                log && log('sftp error: ' + (e && e.stack ? e.stack : e));
                fail(reqid, STATUS.FAILURE);
              });
            };

            sftp.on('REALPATH', (reqid, p) => {
              const v = joinV('/', p);
              sftp.name(reqid, [{ filename: v, longname: v, attrs: {} }]);
            });

            sftp.on('STAT', (reqid, p) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t) return fail(reqid, STATUS.NO_SUCH_FILE);
              if (t.isRoot) return sftp.attrs(reqid, { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 });
              if (!can(t.share, 'r') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              sftp.attrs(reqid, attrsOf(await fsp.stat(t.full)));
            }));

            sftp.on('LSTAT', (reqid, p) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t) return fail(reqid, STATUS.NO_SUCH_FILE);
              if (t.isRoot) return sftp.attrs(reqid, { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 });
              if (!can(t.share, 'r') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              sftp.attrs(reqid, attrsOf(await fsp.lstat(t.full)));
            }));

            sftp.on('FSTAT', (reqid, handle) => guard(reqid, async () => {
              const h = getHandle(handle);
              if (!h) return fail(reqid, STATUS.FAILURE);
              if (h.type === 'dir') return sftp.attrs(reqid, { mode: 0o40755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 });
              sftp.attrs(reqid, attrsOf(await fsp.stat(h.full)));
            }));

            sftp.on('OPENDIR', (reqid, p) => guard(reqid, async () => {
              const v = joinV('/', p);
              const t = resolveSftp(v);
              if (!t) return fail(reqid, STATUS.NO_SUCH_FILE);
              if (!t.isRoot && !can(t.share, 'r')) return fail(reqid, STATUS.PERMISSION_DENIED);
              let names;
              if (t.isRoot) {
                names = shares().map((s) => s.name);
              } else {
                if (!(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
                const st = await fsp.stat(t.full);
                if (!st.isDirectory()) return fail(reqid, STATUS.FAILURE);
                names = (await fsp.readdir(t.full, { withFileTypes: true })).filter((n) => !n.name.startsWith('.') && !n.isSymbolicLink()).map((n) => n.name);
              }
              sftp.handle(reqid, newHandle({ type: 'dir', names, index: 0, base: v }));
            }));

            sftp.on('READDIR', (reqid, handle) => guard(reqid, async () => {
              const h = getHandle(handle);
              if (!h || h.type !== 'dir') return fail(reqid, STATUS.FAILURE);
              if (h.index >= h.names.length) return sftp.status(reqid, STATUS.EOF);
              const batch = [];
              while (h.index < h.names.length && batch.length < 64) {
                const name = h.names[h.index++];
                let st;
                try {
                  if (h.base === '/' || h.base === '') {
                    st = { isDirectory: () => true, mode: 0o40755, size: 0, mtimeMs: Date.now(), atimeMs: Date.now() };
                  } else {
                    const t = resolveSftp(joinV(h.base, name));
                    if (!t || !(await assertInside(t.share.folder, t.full))) continue;
                    st = await fsp.stat(t.full);
                  }
                } catch { continue; }
                batch.push({ filename: name, longname: longname(name, st), attrs: attrsOf(st) });
              }
              if (batch.length === 0) return sftp.status(reqid, STATUS.EOF);
              sftp.name(reqid, batch);
            }));

            sftp.on('OPEN', (reqid, filename, flags, attrs) => guard(reqid, async () => {
              const v = joinV('/', filename);
              const t = resolveSftp(v);
              if (!t || t.isRoot) return fail(reqid, STATUS.NO_SUCH_FILE);
              const wantWrite = !!(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC));
              if (wantWrite && !can(t.share, 'w')) return fail(reqid, STATUS.PERMISSION_DENIED);
              if (!wantWrite && !can(t.share, 'r')) return fail(reqid, STATUS.PERMISSION_DENIED);
              if (!(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              let mode = 'r';
              if (flags & OPEN_MODE.APPEND) mode = 'a';
              else if (wantWrite) {
                if ((flags & OPEN_MODE.CREAT) && (flags & OPEN_MODE.EXCL)) mode = 'wx';
                else if (flags & OPEN_MODE.TRUNC) mode = 'w';
                else mode = 'r+';
              }
              let fh;
              try {
                fh = await fsp.open(t.full, mode);
              } catch (e) {
                if (e.code === 'ENOENT' && (flags & OPEN_MODE.CREAT)) fh = await fsp.open(t.full, 'w');
                else throw e;
              }
              sftp.handle(reqid, newHandle({ type: 'file', fh, full: t.full, writable: wantWrite }));
            }));

            sftp.on('READ', (reqid, handle, offset, length) => guard(reqid, async () => {
              const h = getHandle(handle);
              if (!h || h.type !== 'file') return fail(reqid, STATUS.FAILURE);
              const size = Math.min(length, 64 * 1024);
              const buf = Buffer.alloc(size);
              const { bytesRead } = await h.fh.read(buf, 0, size, offset);
              if (bytesRead === 0) return sftp.status(reqid, STATUS.EOF);
              sftp.data(reqid, buf.subarray(0, bytesRead));
            }));

            sftp.on('WRITE', (reqid, handle, offset, data) => guard(reqid, async () => {
              const h = getHandle(handle);
              if (!h || h.type !== 'file') return fail(reqid, STATUS.FAILURE);
              await h.fh.write(data, 0, data.length, offset);
              ok(reqid);
            }));

            sftp.on('CLOSE', (reqid, handle) => guard(reqid, async () => {
              const id = handle && handle.length >= 4 ? handle.readUInt32BE(0) : -1;
              const h = handles.get(id);
              handles.delete(id);
              if (h && h.type === 'file') await h.fh.close();
              ok(reqid);
            }));

            sftp.on('REMOVE', (reqid, p) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t || t.isRoot) return fail(reqid, STATUS.NO_SUCH_FILE);
              if (!can(t.share, 'd') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              await fsp.unlink(t.full);
              ok(reqid);
            }));

            sftp.on('MKDIR', (reqid, p) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t || t.isRoot) return fail(reqid, STATUS.FAILURE);
              if (!can(t.share, 'w') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              await fsp.mkdir(t.full);
              ok(reqid);
            }));

            sftp.on('RMDIR', (reqid, p) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t || t.isRoot) return fail(reqid, STATUS.FAILURE);
              if (!can(t.share, 'd') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              await fsp.rmdir(t.full);
              ok(reqid);
            }));

            sftp.on('RENAME', (reqid, oldPath, newPath) => guard(reqid, async () => {
              const a = resolveSftp(joinV('/', oldPath));
              const b = resolveSftp(joinV('/', newPath));
              if (!a || !b || a.isRoot || b.isRoot) return fail(reqid, STATUS.NO_SUCH_FILE);
              if (!can(a.share, 'm') || !can(a.share, 'd') || !can(b.share, 'w')) return fail(reqid, STATUS.PERMISSION_DENIED);
              if (!(await assertInside(a.share.folder, a.full)) || !(await assertInside(b.share.folder, b.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              await fsp.rename(a.full, b.full);
              ok(reqid);
            }));

            sftp.on('SETSTAT', (reqid, p, attrs) => guard(reqid, async () => {
              const t = resolveSftp(joinV('/', p));
              if (!t || t.isRoot || !can(t.share, 'w') || !(await assertInside(t.share.folder, t.full))) return fail(reqid, STATUS.PERMISSION_DENIED);
              if (attrs && typeof attrs.mtime === 'number') {
                try { await fsp.utimes(t.full, new Date(), new Date(attrs.mtime * 1000)); } catch { /* ignore */ }
              }
              ok(reqid);
            }));

            sftp.on('FSETSTAT', (reqid, handle, attrs) => guard(reqid, async () => {
              const h = getHandle(handle);
              if (h && h.type === 'file' && h.writable && attrs && typeof attrs.mtime === 'number') {
                try { await h.fh.utimes(new Date(), new Date(attrs.mtime * 1000)); } catch { /* ignore */ }
              }
              ok(reqid);
            }));
          });
        });
      });
      client.on('error', () => { /* connection reset */ });
    };
  }

  function listen(ips, port) {
    const targets = ips && ips.length ? ips : ['0.0.0.0'];
    let firstErr = null;
    let pending = targets.length;
    return new Promise((resolve) => {
      const done = (err) => {
        if (err && !firstErr) firstErr = err;
        if (--pending === 0) resolve(firstErr);
      };
      for (const ip of targets) {
        const srv = new Server(
          {
            hostKeys,
            banner: 'CopyParty SFTP',
            algorithms: {
              kex: [
                'curve25519-sha256', 'curve25519-sha256@libssh.org',
                'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521',
                'diffie-hellman-group-exchange-sha256', 'diffie-hellman-group-exchange-sha1',
                'diffie-hellman-group14-sha256', 'diffie-hellman-group14-sha1',
                'diffie-hellman-group1-sha1',
              ],
              cipher: [
                'aes128-gcm@openssh.com', 'aes256-gcm@openssh.com',
                'aes128-ctr', 'aes192-ctr', 'aes256-ctr',
                'aes128-cbc', 'aes256-cbc', '3des-cbc',
              ],
              serverHostKey: ['ssh-ed25519', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa', 'ecdsa-sha2-nistp256'],
              hmac: ['hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'],
            },
          },
          makeClientHandler()
        );
        srv.on('error', (e) => {
          log && log(`sftp listen ${ip}:${port} failed: ${e.message}`);
          servers.delete(srv);
          done(e);
        });
        srv.listen(port, ip, () => { servers.add(srv); done(null); });
      }
    });
  }

  function close() {
    for (const c of clients) { try { c.end(); } catch { /* ignore */ } }
    clients.clear();
    for (const s of servers) { try { s.close(); } catch { /* ignore */ } }
    servers.clear();
  }

  return { listen, close, activeSockets: clients };
}

module.exports = { createSftpServer, utils };
