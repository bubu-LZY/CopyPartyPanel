'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {
  esc, mimeOf, httpDate, isoDate, etagOf, splitPath, hrefFor,
  createResolver, propXml, multistatus, LockTable, listingPage, humanSize,
} = require('./webdav-core');

const DAV_ALLOW = 'OPTIONS, GET, HEAD, POST, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK, SEARCH';

function createHttpServer(ctx) {
  const { getConfig, checkAuth, log } = ctx;
  const resolve = createResolver(getConfig);
  const locks = new LockTable();

  function permsOf(share) {
    return String(share.perms || '');
  }
  function canRead(share) { return permsOf(share).includes('r'); }
  function canWrite(share) { return permsOf(share).includes('w'); }
  function canDelete(share) { return permsOf(share).includes('d'); }
  function canMove(share) { return permsOf(share).includes('m'); }
  function davOn(share) { return share.protocols ? share.protocols.webdav !== false : true; }

  function send(res, status, body, headers = {}) {
    const h = { 'Content-Type': 'text/plain; charset=utf-8', ...headers };
    if (body !== undefined && body !== null && !h['Content-Length']) h['Content-Length'] = Buffer.byteLength(body);
    res.writeHead(status, h);
    res.end(body);
  }

  async function statTarget(t) {
    if (t.root) return { isDir: true, st: null };
    const st = await fsp.stat(t.full);
    return { isDir: st.isDirectory(), st };
  }

  async function entriesOf(t, cfg) {
    if (t.root) {
      return (cfg.shares || [])
        .filter((s) => s.enabled)
        .map((s) => ({ name: s.name, isDir: true, size: 0, mtime: Date.now() }));
    }
    const items = await fsp.readdir(t.full, { withFileTypes: true });
    const out = [];
    for (const it of items) {
      if (it.name.startsWith('.')) continue;
      try {
        const st = await fsp.stat(path.join(t.full, it.name));
        out.push({ name: it.name, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs });
      } catch { /* skip broken entry */ }
    }
    out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh') : a.isDir ? -1 : 1));
    return out;
  }

  // -------------------------------------------------------------------------
  async function handlePropfind(req, res, t) {
    if (t.share && !davOn(t.share)) return send(res, 403, 'WebDAV disabled for this share');
    if (t.share && !canRead(t.share)) return send(res, 403, 'Forbidden');
    const { isDir, st } = await statTarget(t);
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
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml) });
    res.end(xml);
  }

  async function handleGet(req, res, t) {
    const { isDir, st } = await statTarget(t);
    if (isDir) {
      if (t.share && !canRead(t.share)) return send(res, 403, 'Forbidden');
      const cfg = getConfig();
      const entries = await entriesOf(t, cfg);
      const html = listingPage(ctx, '/' + t.segs.map(encodeURIComponent).join('/') + (t.segs.length ? '/' : ''), entries, t.share ? canWrite(t.share) : false);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
      return res.end(html);
    }
    if (!canRead(t.share)) return send(res, 403, 'Forbidden');
    const range = req.headers.range;
    const headers = {
      'Content-Type': mimeOf(t.full),
      'Last-Modified': httpDate(st.mtime),
      'ETag': etagOf(st),
      'Accept-Ranges': 'bytes',
    };
    if (range && /^bytes=(\d*)-(\d*)$/.test(range.trim())) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let start = m[1] === '' ? Math.max(0, st.size - Number(m[2])) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1);
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(t.full, { start, end }).pipe(res);
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(t.full).pipe(res);
  }

  async function handlePut(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    if (req.headers['content-range']) return send(res, 501, 'Partial PUT not supported');
    let existed = false;
    try { const st = await fsp.stat(t.full); existed = st.isFile(); } catch { /* new file */ }
    await fsp.mkdir(path.dirname(t.full), { recursive: true });
    await new Promise((ok, fail) => {
      const ws = fs.createWriteStream(t.full);
      req.pipe(ws);
      ws.on('finish', ok);
      ws.on('error', fail);
      req.on('error', fail);
    });
    return send(res, existed ? 204 : 201, '', { ETag: etagOf(await fsp.stat(t.full)) });
  }

  async function handleDelete(req, res, t) {
    if (!t.share || !canDelete(t.share)) return send(res, 403, 'Forbidden');
    if (t.segs.length < 2) return send(res, 403, 'Refusing to delete a whole share');
    await fsp.rm(t.full, { recursive: true, force: false });
    return send(res, 204, '');
  }

  async function handleMkcol(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    try { await fsp.mkdir(t.full); } catch (e) {
      if (e.code === 'EEXIST') return send(res, 405, 'Already exists');
      if (e.code === 'ENOENT') return send(res, 409, 'Parent missing');
      throw e;
    }
    return send(res, 201, '');
  }

  async function handleCopyMove(req, res, t, isMove) {
    if (!t.share) return send(res, 403, 'Forbidden');
    if (isMove && !(canMove(t.share) && canWrite(t.share))) return send(res, 403, 'Forbidden');
    if (!isMove && !canWrite(t.share)) return send(res, 403, 'Forbidden');
    const dest = req.headers.destination;
    if (!dest) return send(res, 400, 'Destination header required');
    let destPath;
    try { destPath = decodeURIComponent(new URL(dest, 'http://x').pathname); } catch { return send(res, 400, 'Bad Destination'); }
    const dt = resolve(destPath);
    if (!dt || dt.root) return send(res, 403, 'Bad Destination');
    if (!canWrite(dt.share)) return send(res, 403, 'Forbidden');
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    let exists = false;
    try { await fsp.stat(dt.full); exists = true; } catch { /* not exists */ }
    if (exists && !overwrite) return send(res, 412, 'Destination exists');
    if (exists) await fsp.rm(dt.full, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(dt.full), { recursive: true });
    if (isMove) {
      try { await fsp.rename(t.full, dt.full); }
      catch { await fsp.cp(t.full, dt.full, { recursive: true }); await fsp.rm(t.full, { recursive: true, force: true }); }
    } else {
      await fsp.cp(t.full, dt.full, { recursive: true });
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
      req.on('data', (c) => { size += c.length; if (size > limit) { fail(new Error('body too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
      req.on('error', fail);
    });
  }

  async function handleLock(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    const tokenHdr = req.headers.if && /(<opaquelocktoken:[^>]+>)/.exec(req.headers.if);
    if (tokenHdr) {
      const l = locks.refresh(tokenHdr[1].replace(/[<>]/g, ''));
      if (l) { res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' }); return res.end(lockXml(l)); }
    }
    const body = await readBody(req);
    const owner = (/<D:owner>([\s\S]*?)<\/D:owner>/i.exec(body) || [])[1] || '';
    const timeoutHdr = String(req.headers.timeout || '');
    const m = /Second-(\d+)/i.exec(timeoutHdr);
    const lock = locks.add(t.full, owner.slice(0, 200), m ? Number(m[1]) : 3600);
    const xml = lockXml(lock);
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': '<' + lock.token + '>', 'Content-Length': Buffer.byteLength(xml) });
    return res.end(xml);
  }

  function handleUnlock(req, res) {
    const token = String(req.headers['lock-token'] || '').replace(/[<>]/g, '');
    if (!token || !locks.get(token)) return send(res, 409, 'No such lock');
    locks.remove(token);
    return send(res, 204, '');
  }

  // DASL basicsearch (RFC 5323) — lets clients that support WebDAV search do a simple name search.
  async function handleSearch(req, res, t) {
    const body = await readBody(req);
    const contains = (/<(?:[A-Za-z0-9]+:)?contains[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?contains>/i.exec(body) || [])[1];
    const word = (contains || '').trim().toLowerCase();
    if (!word) return send(res, 400, 'Only basicsearch with D:contains is supported');
    const cfg = getConfig();
    const out = [];
    const maxResults = 500;
    async function walk(dirFull, segs) {
      if (out.length >= maxResults) return;
      let items;
      try { items = await fsp.readdir(dirFull, { withFileTypes: true }); } catch { return; }
      for (const it of items) {
        if (out.length >= maxResults) return;
        if (it.name.startsWith('.')) continue;
        const full = path.join(dirFull, it.name);
        const csegs = [...segs, it.name];
        if (it.name.toLowerCase().includes(word)) {
          try {
            const st = await fsp.stat(full);
            out.push({
              href: hrefFor(csegs, st.isDirectory()),
              props: propXml({ name: it.name }, st, st.isDirectory(), cfg),
            });
          } catch { /* ignore */ }
        }
        if (it.isDirectory()) await walk(full, csegs);
      }
    }
    for (const s of (cfg.shares || []).filter((x) => x.enabled)) {
      await walk(path.resolve(s.folder), [s.name]);
    }
    const xml = multistatus(out);
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml) });
    res.end(xml);
  }

  // simple multipart upload for the HTML listing page
  async function handlePost(req, res, t) {
    if (!t.share || !canWrite(t.share)) return send(res, 403, 'Forbidden');
    const chunks = [];
    for await (const c of req) chunks.push(c);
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
          if (t.full && path.relative(t.share.folder, dest).startsWith('..') === false) {
            await fsp.writeFile(dest, part.subarray(sep + 4));
          }
        }
      }
      pos = next;
    }
    res.writeHead(303, { Location: '/' + t.segs.map(encodeURIComponent).join('/') + '/' });
    res.end();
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
      res.writeHead(200, {
        DAV: '1, 2, 3',
        'MS-Author-Via': 'DAV',
        Allow: DAV_ALLOW,
        'Accept-Ranges': 'bytes',
        'Content-Length': '0',
      });
      return res.end();
    }

    if (pathname === '/mcp' && ctx.handleMcp) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return ctx.handleMcp(req, res, pathname, Buffer.concat(chunks));
    }

    if (!checkAuth(req)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="CopyParty", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      return res.end('401 Unauthorized');
    }

    const t = resolve(pathname);
    if (!t) return send(res, 404, 'Not found');
    if (t.share && !t.share.enabled) return send(res, 404, 'Not found');

    // keep directory URLs ending with a slash so relative links work everywhere
    if (method === 'GET' && !pathname.endsWith('/')) {
      try {
        const st = await fsp.stat(t.full);
        if (st.isDirectory()) {
          res.writeHead(301, { Location: pathname + '/' });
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
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml) });
          return res.end(xml);
        }
        case 'LOCK': return await handleLock(req, res, t);
        case 'UNLOCK': return handleUnlock(req, res);
        case 'SEARCH': return await handleSearch(req, res, t);
        case 'POST': return await handlePost(req, res, t);
        default: return send(res, 405, 'Method not allowed', { Allow: DAV_ALLOW });
      }
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return send(res, 404, 'Not found');
      log && log('http error: ' + (err && err.stack ? err.stack : err));
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    }
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => { /* client aborted the request */ });
    res.on('error', () => { /* client went away mid-response */ });
    handler(req, res);
  });
  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  server.keepAliveTimeout = 65000;
  return server;
}

module.exports = { createHttpServer };
