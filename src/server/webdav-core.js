'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed', '.pdf': 'application/pdf', '.exe': 'application/octet-stream',
  '.iso': 'application/octet-stream', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
function mimeOf(p) { return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'; }

function httpDate(d) { return new Date(d).toUTCString(); }
function isoDate(d) { return new Date(d).toISOString().replace(/\.\d+Z$/, 'Z'); }
function etagOf(st) { return '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"'; }

function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 校验真实路径（含 NTFS junction / 符号链接）是否仍在共享根目录内 */
async function safeRealPath(folder, full) {
  const realRoot = await fsp.realpath(folder);
  const realFull = await fsp.realpath(full);
  if (!inside(realRoot, realFull)) return null;
  return realFull;
}

/** 校验真实路径仍在共享根目录内；允许目标不存在（逐级向上找已存在祖先做 realpath） */
async function assertInside(folder, full) {
  if (!folder || !full) return false;
  let realRoot;
  try { realRoot = await fsp.realpath(path.resolve(folder)); } catch { return false; }
  let cur = full;
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsp.realpath(cur);
      return inside(realRoot, tail.length ? path.join(real, ...tail) : real);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return false;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return false;
}

function splitPath(pathname) {
  return pathname.split('/').filter((s) => s.length > 0);
}

function hrefFor(segs, isDir) {
  const enc = segs.map((s) => encodeURIComponent(s)).join('/');
  let h = '/' + enc;
  if (isDir && !h.endsWith('/')) h += '/';
  return h;
}

/**
 * The virtual file tree served by HTTP / WebDAV.
 * /                     -> list of shares
 * /<share>              -> share root
 * /<share>/<rel...>     -> file or folder inside a share
 */
function createResolver(getConfig) {
  return function resolve(pathname) {
    const cfg = getConfig();
    const segs = splitPath(pathname);
    if (segs.length === 0) {
      return { root: true, segs: [], name: '', isDir: true, share: null };
    }
    const share = (cfg.shares || []).find((s) => s.enabled && s.name === segs[0]);
    if (!share) return null;
    const relSegs = segs.slice(1);
    const folder = path.resolve(share.folder);
    const full = path.join(folder, ...relSegs);
    if (!inside(folder, full)) return null;
    return {
      root: false,
      share,
      segs,
      name: relSegs.length ? relSegs[relSegs.length - 1] : share.name,
      full,
      isDir: relSegs.length === 0 ? true : null, // null = stat on demand
    };
  };
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

function propXml(target, st, isDir, cfg) {
  const parts = [];
  const name = target.name || '';
  parts.push(`<D:displayname>${esc(name)}</D:displayname>`);
  if (isDir) {
    parts.push('<D:resourcetype><D:collection/></D:resourcetype>');
  } else {
    parts.push('<D:resourcetype/>');
    parts.push(`<D:getcontentlength>${st ? st.size : 0}</D:getcontentlength>`);
    parts.push(`<D:getcontenttype>${esc(mimeOf(target.name || ''))}</D:getcontenttype>`);
  }
  if (st) {
    parts.push(`<D:getlastmodified>${httpDate(st.mtime)}</D:getlastmodified>`);
    parts.push(`<D:creationdate>${isoDate(st.birthtimeMs || st.ctime)}</D:creationdate>`);
    parts.push(`<D:getetag>${esc(etagOf(st))}</D:getetag>`);
  }
  parts.push(
    '<D:supportedlock>' +
      '<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>' +
      '<D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>' +
      '</D:supportedlock>'
  );
  parts.push('<D:lockdiscovery/>');
  if (isDir) {
    parts.push('<D:quota-available-bytes>1099511627776</D:quota-available-bytes>');
    parts.push('<D:quota-used-bytes>0</D:quota-used-bytes>');
  }
  return parts.join('');
}

function multistatus(entries) {
  const out = ['<?xml version="1.0" encoding="utf-8"?>', '<D:multistatus xmlns:D="DAV:">'];
  for (const e of entries) {
    out.push('<D:response>');
    out.push(`<D:href>${esc(e.href)}</D:href>`);
    if (e.missing) {
      out.push('<D:status>HTTP/1.1 404 Not Found</D:status>');
    } else {
      out.push('<D:propstat><D:prop>' + e.props + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>');
    }
    out.push('</D:response>');
  }
  out.push('</D:multistatus>');
  return out.join('');
}

// ---------------------------------------------------------------------------
// Locks (in-memory; enough for Windows WebClient / Finder / Office)
// ---------------------------------------------------------------------------

class LockTable {
  constructor() { this.locks = new Map(); } // token -> {path, owner, timeout, expires}
  add(p, owner, timeoutSec) {
    const maxLocks = 256;
    if (this.locks.size >= maxLocks) this.prune();
    if (this.locks.size >= maxLocks) return null;
    const sec = Math.min(Math.max(Number(timeoutSec) || 3600, 1), 3600);
    const token = 'opaquelocktoken:' + require('crypto').randomUUID();
    const lock = { token, path: p, owner: owner || '', timeout: sec, expires: Date.now() + sec * 1000 };
    this.locks.set(token, lock);
    return lock;
  }
  prune() {
    const now = Date.now();
    for (const [k, l] of this.locks) if (l.expires < now) this.locks.delete(k);
  }
  get(token) {
    const l = this.locks.get(token);
    if (!l) return null;
    if (l.expires < Date.now()) { this.locks.delete(token); return null; }
    return l;
  }
  byPath(p, owner) {
    const now = Date.now();
    for (const [k, l] of this.locks) {
      if (l.expires < now) { this.locks.delete(k); continue; }
      if (l.path === p && (owner === undefined || l.owner === owner)) return l;
    }
    return null;
  }
  remove(token) { this.locks.delete(token); }
  refresh(token, timeoutSec) {
    const l = this.get(token);
    if (!l) return null;
    l.timeout = timeoutSec || l.timeout;
    l.expires = Date.now() + l.timeout * 1000;
    return l;
  }
}

// ---------------------------------------------------------------------------
// HTML directory listing
// ---------------------------------------------------------------------------

function listingPage(ctx, base, entries, writable) {
  const rows = [];
  if (base !== '/') rows.push(`<tr><td><a href="../">⬆ 返回上一级</a></td><td></td><td></td></tr>`);
  for (const e of entries) {
    const href = encodeURIComponent(e.name) + (e.isDir ? '/' : '');
    rows.push(
      `<tr><td>${e.isDir ? '📁' : '📄'} <a href="${href}">${esc(e.name)}${e.isDir ? '/' : ''}</a></td>` +
        `<td>${e.isDir ? '-' : humanSize(e.size)}</td><td>${new Date(e.mtime).toLocaleString()}</td></tr>`
    );
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(base)}</title>
<style>
body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:0;background:#f5f6f8;color:#1d1d1f}
.wrap{max-width:960px;margin:0 auto;padding:24px}
h1{font-size:18px;font-weight:600;margin:0 0 16px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.06)}
td{padding:10px 14px;border-bottom:1px solid #f0f0f2;font-size:14px}
tr:last-child td{border-bottom:none}
a{color:#0a66c2;text-decoration:none}
.up{margin-top:16px;background:#fff;border-radius:12px;padding:14px;box-shadow:0 1px 3px rgba(0,0,0,.06);font-size:14px}
</style></head><body><div class="wrap"><h1>${esc(base)}</h1><table>${rows.join('') || '<tr><td>（空目录）</td></tr>'}</table>${
    writable
      ? `<form class="up" method="POST" enctype="multipart/form-data" action="${esc(base)}"><input type="file" name="file" multiple> <button>上传</button></form>`
      : ''
  }</div></body></html>`;
}
function humanSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

module.exports = {
  esc, mimeOf, httpDate, isoDate, etagOf, inside, splitPath, hrefFor,
  createResolver, safeRealPath, assertInside, propXml, multistatus, LockTable, listingPage, humanSize,
};
