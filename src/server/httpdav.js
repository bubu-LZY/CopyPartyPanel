'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {
  esc, mimeOf, httpDate, isoDate, etagOf, inside, safeRealPath, assertInside, splitPath, hrefFor,
  createResolver, propXml, multistatus, LockTable, listingPage, humanSize,
} = require('./webdav-core');

const DAV_ALLOW = 'OPTIONS, GET, HEAD, POST, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK, SEARCH';
const DAV_METHODS = new Set(['PROPFIND', 'PROPPATCH', 'LOCK', 'UNLOCK', 'COPY', 'MOVE', 'MKCOL', 'SEARCH', 'PUT', 'DELETE']);
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'X-Frame-Options': 'DENY',
};
const MAX_MCP_BODY = 1 << 20;      // 1 MB
const MAX_POST_BODY = 256 << 20;   // 256 MB
const MAX_SEARCH_DEPTH = 8;

function createHttpServer(ctx) {
  const { getConfig, checkAuth, log } = ctx;
  const resolve = createResolver(getConfig);
  const locks = ctx.sharedLocks || new LockTable();

  function permsOf(share) { return String(share.perms || ''); }
  function canRead(share) { return permsOf(share).includes('r'); }
  function canWrite(share) { return permsOf(share).includes('w'); }
  function canDelete(share) { return permsOf(share).includes('d'); }
  function canMove(share) { return permsOf(share).includes('m'); }
  function davOn(share) { return !!(share.protocols && share.protocols.webdav); }
  function httpOn(share) { return !!(share.protocols && share.protocols.http); }
  function ownerOf(req) {
    return crypto.createHash('sha256').update(String(req.headers.authorization || '')).digest('hex').slice(0, 16);
  }

  function send(res, status, body, headers = {}) {
    if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) body = JSON.stringify(body);
    const h = { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS, ...headers };
    if (body !== undefined && body !== null && !h['Content-Length']) h['Content-Length'] = Buffer.byteLength(body);
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, h);
    res.end(body);
  }

  async function statTarget(t) {
    if (t.root) return { isDir: true, st: null };
    if (!(await assertInside(t.share.folder, t.full))) return null;
    const st = await fsp.stat(t.full);
    return { isDir: st.isDirectory(), st };
  }

  function canReadEntry(s) { return s.enabled && canRead(s) && (httpOn(s) || davOn(s)); }

  async function entriesOf(t, cfg) {
    if (t.root) {
      return (cfg.shares || [])
        .filter(canReadEntry)
        .map((s) => ({ name: s.name, isDir: true, size: 0, mtime: Date.now() }));
    }
    const items = await fsp.readdir(t.full, { withFileTypes: true });
    const out = [];
    for (const it of items) {
      if (it.name.startsWith('.') || it.isSymbolicLink()) continue;
      try {
        const full = path.join(t.full, it.name);
        if (!(await assertInside(t.share.folder, full))) continue;
        const st = await fsp.stat(full);
        out.push({ name: it.name, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs });
      } catch { /* skip broken entry */ }
    }
    out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh') : a.isDir ? -1 : 1));
    return out;
  }

  function checkWriteLock(req, res, t) {
    if (!t || !t.share) return true;
    const owner = ownerOf(req);
    const conflict = locks.byPath(t.full, owner);
    if (conflict) {
      send(res, 423, 'Locked', { 'Lock-Token': '<' + conflict.token + '>' });
      return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  async function handlePropfind(req, res, t) {
    if (t.share && (!davOn(t.share) || !canRead(t.share))) return send(res, 403, 'Forbidden');
    const s = await statTarget(t);
    if (!s) return send(res, 404, 'Not found');
    const { isDir, st } = s;
    const depth = String(req.headers.depth || '1').toLowerCase();
    const cfg = getConfig();
    const out = [];
    out.push({ href: hrefFor(t.segs, isDir), props: propXml(t, st, isDir, cfg) });
    if (isDir && depth !== '0') {
      const entries = await entriesOf(t, cfg);
      for (const e of entries) {
        const childSegs = [...t.segs, e.name];
        out.push({
          href: hrefFor(childSegs, e.isDir),
          props: propXml({ name: e.name }, { size: e.size, mtime: e.mtime, mtimeMs: e.mtime, birthtimeMs: e.mtime, ctime: e.mtime }, e.isDir, cfg),
        });
      }
    }
    const xml = multistatus(out);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', ...SEC_HEADERS, 'Content-Length': Buffer.byteLength(xml) });
    res.end(xml);
  }

  function streamFile(req, res, full, opts = {}) {
    const rs = fs.createReadStream(full, opts);
    const closeRs = () => { try { if (!rs.destroyed) rs.destroy(); } catch { /* ignore */ } };
    rs.on('error', () => {
      closeRs();
      if (!res.headersSent) send(res, 500, 'Read error');
      else res.end();
    });
    res.on('close', () => { if (!res.writableEnded) closeRs(); });
    rs.pipe(res);
  }

  async function handleGet(req, res, t) {
    const s = await statTarget(t);
    if (!s) return send(res, 404, 'Not found');
    const { isDir, st } = s;
    if (!canRead(t.share) || (t.share && !httpOn(t.share))) return send(res, 403, 'Forbidden');
    if (isDir) {
      const cfg = getConfig();
      const entries = await entriesOf(t, cfg);
      const html = listingPage(ctx, '/' + t.segs.map(encodeURIComponent).join('/') + (t.segs.length ? '/' : ''), entries, canWrite(t.share) && httpOn(t.share));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC_HEADERS, 'Content-Length': Buffer.byteLength(html) });
      return res.end(html);
    }
    const range = req.headers.range;
    const headers = {
      ...SEC_HEADERS,
      'Content-Type': mimeOf(t.full),
      'Last-Modified': httpDate(st.mtime),
      'ETag': etagOf(st),
      'Accept-Ranges': 'bytes',
    };
    if (/\.(html?|svg|xhtml|xml)$/i.test(t.full)) {
      headers['Content-Disposition'] = 'attachment';
    }
    if (req.headers['if-none-match'] === etagOf(st)) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, ...SEC_HEADERS });
        return res.end();
      }
      let start = m[1] === '' ? Math.max(0, st.size - Number(m[2])) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1);
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, ...SEC_HEADERS });
        return res.end();
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') return res.end();
      return streamFile(req, res, t.full, { start, end });
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    streamFile(req, res, t.full);
  }

  async function handlePut(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    if (!checkWriteLock(req, res, t)) return;
    if (req.headers['content-range']) return send(res, 501, 'Partial PUT not supported');
    let existed = false;
    try { const st = await fsp.stat(t.full); existed = st.isDirectory() ? null : true; } catch { /* new file */ }
    if (existed === null) return send(res, 405, 'Cannot PUT onto a directory');
    await fsp.mkdir(path.dirname(t.full), { recursive: true });
    const tmp = path.join(path.dirname(t.full), '.cpp-' + crypto.randomBytes(8).toString('hex') + '.tmp');
    try {
      await new Promise((ok, fail) => {
        const ws = fs.createWriteStream(tmp);
        let aborted = false;
        const onAbort = () => { aborted = true; ws.destroy(); };
        req.on('aborted', onAbort);
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', () => { req.off('aborted', onAbort); ok(); });
        req.pipe(ws);
      });
      await fsp.rename(tmp, t.full);
    } catch {
      try { await fsp.rm(tmp, { force: true }); } catch { /* ignore */ }
      throw new Error('upload interrupted');
    }
    return send(res, existed ? 204 : 201, '', { ETag: etagOf(await fsp.stat(t.full)) });
  }

  async function handleDelete(req, res, t) {
    if (!t.share || !canDelete(t.share)) return send(res, 403, 'Forbidden');
    if (t.segs.length < 2) return send(res, 403, 'Refusing to delete a whole share');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    if (!checkWriteLock(req, res, t)) return;
    await fsp.rm(t.full, { recursive: true, force: false });
    return send(res, 204, '');
  }

  async function handleMkcol(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    if (!checkWriteLock(req, res, t)) return;
    try { await fsp.mkdir(t.full); } catch (e) {
      if (e.code === 'EEXIST') return send(res, 405, 'Already exists');
      if (e.code === 'ENOENT') return send(res, 409, 'Parent missing');
      throw e;
    }
    return send(res, 201, '');
  }

  async function handleCopyMove(req, res, t, isMove) {
    if (!t.share) return send(res, 403, 'Forbidden');
    if (isMove && !(canMove(t.share) && canDelete(t.share) && canWrite(t.share))) return send(res, 403, 'Forbidden');
    if (!isMove && !(canRead(t.share) && canWrite(t.share))) return send(res, 403, 'Forbidden');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    if (!checkWriteLock(req, res, t)) return;
    const dest = req.headers.destination;
    if (!dest) return send(res, 400, 'Destination header required');
    let destPath;
    try { destPath = decodeURIComponent(new URL(dest, 'http://x').pathname); } catch { return send(res, 400, 'Bad Destination'); }
    const dt = resolve(destPath);
    if (!dt || dt.root || !canWrite(dt.share) || !(await assertInside(dt.share.folder, dt.full))) return send(res, 403, 'Bad Destination');
    if (!checkWriteLock(req, res, dt)) return;
    const srcReal = await safeRealPath(t.share.folder, t.full);
    const dstReal = await assertInside(dt.share.folder, dt.full) ? dt.full : null;
    const srcNorm = path.resolve(srcReal || t.full).toLowerCase();
    const dstNorm = path.resolve(dstReal || dt.full).toLowerCase();
    if (srcNorm === dstNorm) return send(res, 403, 'Source and destination are identical');
    if (isMove && dstNorm.startsWith(srcNorm + path.sep)) {
      return send(res, 403, 'Cannot move a directory into itself');
    }
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    let exists = false;
    try { await fsp.stat(dt.full); exists = true; } catch { /* not exists */ }
    if (exists && !overwrite) return send(res, 412, 'Destination exists');
    await fsp.mkdir(path.dirname(dt.full), { recursive: true });
    // 先写临时目标再原子替换，避免删除源/目标后复制失败导致数据丢失
    const stage = path.join(path.dirname(dt.full), '.cpp-mv-' + crypto.randomBytes(8).toString('hex'));
    try {
      if (isMove) {
        try { await fsp.rename(t.full, stage); }
        catch { await fsp.cp(t.full, stage, { recursive: true }); await fsp.rm(t.full, { recursive: true, force: true }); }
      } else {
        await fsp.cp(t.full, stage, { recursive: true });
      }
      if (exists) await fsp.rm(dt.full, { recursive: true, force: true });
      await fsp.rename(stage, dt.full);
    } catch {
      try { await fsp.rm(stage, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new Error('copy/move failed');
    }
    return send(res, exists ? 204 : 201, '');
  }

  function lockXml(lock) {
    return `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>` +
      `<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth>` +
      `<D:owner>${esc(lock.owner)}</D:owner><D:timeout>Second-${lock.timeout}</D:timeout>` +
      `<D:locktoken><D:href>${esc(lock.token)}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
  }

  async function readBody(req, limit = 1 << 20) {
    return new Promise((ok, fail) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          fail(Object.assign(new Error('body too large'), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
      req.on('error', fail);
    });
  }

  async function handleLock(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    const owner = ownerOf(req);
    const tokenHdr = req.headers.if && /(<opaquelocktoken:[^>]+>)/.exec(req.headers.if);
    if (tokenHdr) {
      const l = locks.refresh(tokenHdr[1].replace(/[<>]/g, ''));
      if (l && l.owner === owner) {
        res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', ...SEC_HEADERS });
        return res.end(lockXml(l));
      }
    }
    if (locks.byPath(t.full, owner)) return send(res, 423, 'Already locked');
    const body = await readBody(req);
    const ownerName = (/<D:owner>([\s\S]*?)<\/D:owner>/i.exec(body) || [])[1] || '';
    const m = /Second-(\d+)/i.exec(String(req.headers.timeout || ''));
    const lock = locks.add(t.full, ownerName.slice(0, 200), m ? Number(m[1]) : 3600, owner);
    if (!lock) return send(res, 503, 'Too many locks');
    lock.ownerKey = owner;
    const xml = lockXml(lock);
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', ...SEC_HEADERS, 'Lock-Token': '<' + lock.token + '>', 'Content-Length': Buffer.byteLength(xml) });
    return res.end(xml);
  }

  function handleUnlock(req, res, t) {
    const token = String(req.headers['lock-token'] || '').replace(/[<>]/g, '');
    const l = locks.get(token);
    if (!l || l.ownerKey !== ownerOf(req)) return send(res, 409, 'No such lock');
    locks.remove(token);
    return send(res, 204, '');
  }

  // DASL basicsearch (RFC 5323)
  async function handleSearch(req, res, t) {
    if (t.share && (!davOn(t.share) || !canRead(t.share))) return send(res, 403, 'Forbidden');
    const body = await readBody(req);
    const contains = (/<(?:[A-Za-z0-9]+:)?contains[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?contains>/i.exec(body) || [])[1];
    const word = (contains || '').trim().toLowerCase();
    if (!word) return send(res, 400, 'Only basicsearch with D:contains is supported');
    const cfg = getConfig();
    const out = [];
    const maxResults = 500;
    let scanned = 0;
    async function walk(dirFull, segs, share, depth) {
      if (out.length >= maxResults || depth > MAX_SEARCH_DEPTH || ++scanned > 5000) return;
      if (!(await assertInside(share.folder, dirFull))) return;
      let items;
      try { items = await fsp.readdir(dirFull, { withFileTypes: true }); } catch { return; }
      for (const it of items) {
        if (out.length >= maxResults) return;
        if (it.name.startsWith('.') || it.isSymbolicLink()) continue;
        const full = path.join(dirFull, it.name);
        const csegs = [...segs, it.name];
        if (!(await assertInside(share.folder, full))) continue;
        if (it.name.toLowerCase().includes(word)) {
          try {
            const st = await fsp.stat(full);
            out.push({ href: hrefFor(csegs, st.isDirectory()), props: propXml({ name: it.name }, st, st.isDirectory(), cfg) });
          } catch { /* ignore */ }
        }
        if (it.isDirectory()) await walk(full, csegs, share, depth + 1);
      }
    }
    const targets = t.share ? [t.share] : (cfg.shares || []).filter((s) => s.enabled && davOn(s) && canRead(s));
    for (const s of targets) await walk(path.resolve(s.folder), [s.name], s, 0);
    const xml = multistatus(out);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', ...SEC_HEADERS, 'Content-Length': Buffer.byteLength(xml) });
    res.end(xml);
  }

  // simple multipart upload for the HTML listing page
  async function handlePost(req, res, t) {
    if (!t.share || !canWrite(t.share) || !httpOn(t.share)) return send(res, 403, 'Forbidden');
    if (!(await assertInside(t.share.folder, t.full))) return send(res, 403, 'Forbidden');
    if (!checkWriteLock(req, res, t)) return;
    try {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_POST_BODY) return send(res, 413, 'Upload too large');
        chunks.push(c);
      }
      const buf = Buffer.concat(chunks);
      const ctype = String(req.headers['content-type'] || '');
      const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
      if (!bm) return send(res, 400, 'Bad upload');
      const boundary = Buffer.from('--' + (bm[1] || bm[2]).trim());
      let pos = buf.indexOf(boundary);
      while (pos >= 0) {
        const start = pos + boundary.length + 2;
        const next = buf.indexOf(boundary, start);
        if (next < 0) break;
        const part = buf.subarray(start, next - 2);
        const sep = part.indexOf('\r\n\r\n');
        if (sep > 0) {
          const head = part.subarray(0, sep).toString('utf8');
          const fm = /filename="([^"]*)"/i.exec(head);
          if (fm && fm[1]) {
            const name = path.basename(fm[1]);
            const dest = path.join(t.full, name);
            if (name && name !== '.' && name !== '..' && (await assertInside(t.share.folder, dest))) {
              await fsp.writeFile(dest, part.subarray(sep + 4));
            }
          }
        }
        pos = next;
      }
      res.writeHead(303, { ...SEC_HEADERS, Location: '/' + t.segs.map(encodeURIComponent).join('/') + '/' });
      res.end();
    } catch (e) {
      if (e && e.status === 413) return;
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return send(res, 400, 'Bad request');
    }
    if (pathname.includes('\0')) return send(res, 400, 'Bad request');

    if (method === 'OPTIONS') {
      res.writeHead(200, { ...SEC_HEADERS, DAV: '1, 2, 3', 'MS-Author-Via': 'DAV', Allow: DAV_ALLOW, 'Accept-Ranges': 'bytes', 'Content-Length': '0' });
      return res.end();
    }

    if (pathname === '/mcp' && ctx.handleMcp) {
      // 先鉴权再读请求体，避免未认证请求耗尽内存
      if (ctx.checkMcpAuth && !ctx.checkMcpAuth(req)) {
        return send(res, 401, { error: 'MCP 令牌无效' });
      }
      const len = Number(req.headers['content-length'] || 0);
      if (len > MAX_MCP_BODY) return send(res, 413, 'Request too large');
      const chunks = [];
      let size = 0;
      try {
        for await (const c of req) {
          size += c.length;
          if (size > MAX_MCP_BODY) return send(res, 413, 'Request too large');
          chunks.push(c);
        }
      } catch { return; }
      return ctx.handleMcp(req, res, pathname, Buffer.concat(chunks));
    }

    if (!checkAuth(req)) {
      res.writeHead(401, {
        ...SEC_HEADERS,
        'WWW-Authenticate': 'Basic realm="CopyParty", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      return res.end('401 Unauthorized');
    }

    const t = resolve(pathname);
    if (!t) return send(res, 404, 'Not found');
    if (t.share && !t.share.enabled) return send(res, 404, 'Not found');

    // 按共享的协议开关拦截
    if (t.share) {
      if (DAV_METHODS.has(method) && !davOn(t.share)) return send(res, 403, 'WebDAV disabled for this share');
      if ((method === 'GET' || method === 'HEAD' || method === 'POST') && !httpOn(t.share)) return send(res, 403, 'HTTP disabled for this share');
    } else if (DAV_METHODS.has(method) && (method === 'SEARCH' || method === 'PROPFIND') && !(getConfig().shares || []).some((s) => s.enabled && davOn(s) && canRead(s))) {
      return send(res, 403, 'WebDAV disabled');
    }

    // keep directory URLs ending with a slash so relative links work everywhere
    if (method === 'GET' && !pathname.endsWith('/') && t.share && httpOn(t.share)) {
      try {
        const st = await fsp.stat(t.full);
        if (st.isDirectory()) {
          res.writeHead(301, { ...SEC_HEADERS, Location: '/' + t.segs.map(encodeURIComponent).join('/') + '/' });
          return res.end();
        }
      } catch { /* fallthrough -> 404 below */ }
    }

    try {
      switch (method) {
        case 'PROPFIND': return await handlePropfind(req, res, t);
        case 'GET':
        case 'HEAD': return await handleGet(req, res, t);
        case 'PUT': return await handlePut(req, res, t);
        case 'DELETE': return await handleDelete(req, res, t);
        case 'MKCOL': return await handleMkcol(req, res, t);
        case 'COPY': return await handleCopyMove(req, res, t, false);
        case 'MOVE': return await handleCopyMove(req, res, t, true);
        case 'PROPPATCH': {
          const xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response>' +
            `<D:href>${esc(hrefFor(t.segs, t.root || false))}</D:href>` +
            '<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>';
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', ...SEC_HEADERS, 'Content-Length': Buffer.byteLength(xml) });
          return res.end(xml);
        }
        case 'LOCK': return await handleLock(req, res, t);
        case 'UNLOCK': return handleUnlock(req, res, t);
        case 'SEARCH': return await handleSearch(req, res, t);
        case 'POST': return await handlePost(req, res, t);
        default: return send(res, 405, 'Method not allowed', { Allow: DAV_ALLOW });
      }
    } catch (err) {
      if (err && err.status === 413) return send(res, 413, 'Payload too large');
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return send(res, 404, 'Not found');
      log && log('http error: ' + (err && err.message ? err.message : err));
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    }
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => { /* client aborted the request */ });
    res.on('error', () => { /* client went away mid-response */ });
    handler(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    });
  });
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  server.keepAliveTimeout = 65000;
  server.requestTimeout = 60000;
  server.headersTimeout = 20000;
  return server;
}

module.exports = { createHttpServer };
