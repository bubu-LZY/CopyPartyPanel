/* ==========================================================================
   CopyParty 面板 · 管理界面逻辑（v2 多文件夹）
   仅与本机 127.0.0.1 上的面板服务通信，所有写操作都携带 X-Panel-Token。
   ========================================================================== */
(function () {
  'use strict';

  // ---------------------------------------------------------------- 基础工具

  const TOKEN = (document.querySelector('meta[name="panel-token"]') || {}).content || '';
  const PANEL_PORT = Number(location.port) || 80;
  const PERM_ORDER = ['r', 'w', 'm', 'd', 'a', '.'];
  const WEB_PROTOS = ['http', 'https', 'webdav', 'ftp', 'tftp'];
  const PROTO_NAMES = { http: 'HTTP', https: 'HTTPS', webdav: 'WebDAV', ftp: 'FTP', tftp: 'TFTP', smb: 'SMB' };
  const SMB_PORT = 445;
  const MAX_SHARES = 32;
  const SMB_NAME_BAD = /[\\/:*?"<>|\x00-\x1f]/;
  const PASSIVE_START = 12000;
  const PASSIVE_END = 12099;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  class ApiError extends Error {
    constructor(message, code, status) {
      super(message);
      this.name = 'ApiError';
      this.code = code || 'error';
      this.status = status || 0;
    }
  }

  async function api(path, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const timeout = opts.timeout || 10000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const headers = { 'X-Panel-Token': TOKEN };
    const init = { method: method, headers: headers, cache: 'no-store', signal: controller.signal };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new ApiError('请求超时，请稍后重试', 'timeout', 0);
      throw new ApiError('无法连接面板服务，请确认托盘程序仍在运行', 'network', 0);
    }
    clearTimeout(timer);
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const message = (data && data.error) || '请求失败（HTTP ' + res.status + '）';
      throw new ApiError(message, (data && data.code) || 'http_error', res.status);
    }
    return data || {};
  }

  // ---------------------------------------------------------------- 小工具

  function canonicalPerms(list) {
    const set = new Set((Array.isArray(list) ? list : []).filter((p) => PERM_ORDER.indexOf(p) !== -1));
    if ((set.has('a') || set.has('.')) && !set.has('r')) set.add('r');
    return PERM_ORDER.filter((p) => set.has(p));
  }

  function describePerms(perms) {
    const cp = new Set(canonicalPerms(perms));
    if (cp.size === 1 && cp.has('w')) return '仅上传（投递箱，不能浏览或下载）';
    const parts = [];
    if (cp.has('r')) parts.push('浏览与下载');
    if (cp.has('w')) parts.push('上传');
    if (cp.has('m')) parts.push('移动');
    if (cp.has('d')) parts.push('删除');
    if (cp.has('a')) parts.push('管理面板');
    if (cp.has('.')) parts.push('查看隐藏文件');
    return parts.length ? parts.join('、') : '无权限';
  }

  function protoLabel(protocols) {
    const p = protocols || {};
    const names = ['http', 'https', 'webdav', 'ftp', 'tftp', 'smb'].filter((k) => p[k]).map((k) => PROTO_NAMES[k]);
    return names.length ? names.join(' / ') : '未启用任何协议';
  }

  function baseName(path) {
    const s = String(path || '').trim();
    if (/^[A-Za-z]:[\\/]?$/.test(s)) return s[0].toUpperCase() + ' 盘';
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function folderTitle(path) {
    const s = String(path || '').trim();
    if (/^[A-Za-z]:[\\/]?$/.test(s)) return s[0].toUpperCase() + ' 盘根目录';
    return baseName(s) || '未命名文件夹';
  }

  function fmtUptime(sec) {
    let s = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(s / 86400);
    s -= d * 86400;
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    if (d > 0) return d + ' 天 ' + h + ' 小时';
    if (h > 0) return h + ' 小时 ' + String(m).padStart(2, '0') + ' 分';
    if (m > 0) return m + ' 分 ' + String(s).padStart(2, '0') + ' 秒';
    return s + ' 秒';
  }

  function portNum(v) {
    if (v === '' || v === null || v === undefined) return NaN;
    const n = Number(v);
    return Number.isInteger(n) ? n : NaN;
  }

  const MODES = ['lan', 'overlay', 'both'];
  const MODE_NAMES = { lan: '局域网共享', overlay: '组网共享', both: '局域网 + 组网' };
  function modeLabel(mode) {
    return MODE_NAMES[mode] || MODE_NAMES.lan;
  }
  function modeUsesOverlay(mode) {
    return mode === 'overlay' || mode === 'both';
  }

  function newShareId(taken) {
    const used = taken || new Set();
    for (let i = 0; i < 1000; i++) {
      const id = 's' + Date.now().toString(36) + i.toString(36);
      if (!used.has(id)) return id;
    }
    return 's' + Math.random().toString(36).slice(2, 12);
  }

  function normalizeShare(raw, taken) {
    const s = raw || {};
    const id = typeof s.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(s.id) && !(taken || new Set()).has(s.id)
      ? s.id
      : newShareId(taken);
    if (taken) taken.add(id);
    return {
      id: id,
      folder: String(s.folder === null || s.folder === undefined ? '' : s.folder).trim(),
      enabled: s.enabled !== false,
      permissions: canonicalPerms(s.permissions || ['r']),
      web: s.web !== false,
      smb: !!s.smb,
      smb_name: String(s.smb_name === null || s.smb_name === undefined ? '' : s.smb_name).trim(),
      smb_anonymous: !!s.smb_anonymous,
    };
  }

  function normalizeCfg(raw) {
    const c = raw || {};
    const p = c.protocols || {};
    const ports = c.ports || {};
    const mode = MODES.indexOf(c.mode) !== -1 ? c.mode : 'lan';
    const taken = new Set();
    let shares = [];
    if (Array.isArray(c.shares) && c.shares.length) {
      shares = c.shares.map((s) => normalizeShare(s, taken));
    } else if (typeof c.folder === 'string' && c.folder.trim()) {
      // v1 单文件夹配置迁移
      shares = [normalizeShare({
        id: 'slegacy01',
        folder: c.folder,
        enabled: true,
        permissions: c.permissions || ['r'],
        web: true,
        smb: !!p.smb,
        smb_name: 'CopyParty',
        smb_anonymous: !!c.smb_anonymous,
      }, taken)];
    }
    return {
      shares: shares,
      mode: mode,
      bind_ip: String(c.bind_ip === null || c.bind_ip === undefined ? '' : c.bind_ip).trim(),
      bind_ip_overlay: mode === 'both' ? String(c.bind_ip_overlay === null || c.bind_ip_overlay === undefined ? '' : c.bind_ip_overlay).trim() : '',
      protocols: { http: !!p.http, https: !!p.https, webdav: !!p.webdav, ftp: !!p.ftp, tftp: !!p.tftp, smb: !!p.smb },
      ports: { web: portNum(ports.web), ftp: portNum(ports.ftp), tftp: portNum(ports.tftp) },
      password: String(c.password === null || c.password === undefined ? '' : c.password),
      ftp_user: String(c.ftp_user === null || c.ftp_user === undefined ? '' : c.ftp_user).trim(),
      ftp_password: String(c.ftp_password === null || c.ftp_password === undefined ? '' : c.ftp_password),
      mcp: normalizeMcp(c.mcp),
      share_enabled: c.share_enabled !== false,
    };
  }

  function normalizeMcp(raw) {
    const m = raw && typeof raw === 'object' ? raw : {};
    return { enabled: m.enabled !== false, allow_lan: m.allow_lan !== false, allow_overlay: m.allow_overlay !== false };
  }

  function cfgForCompare(c) {
    const n = normalizeCfg(c);
    const port = (v) => (Number.isFinite(v) ? v : null);
    return {
      shares: n.shares.map((s) => ({
        id: s.id,
        folder: s.folder,
        enabled: s.enabled,
        permissions: s.permissions,
        web: s.web,
        smb: s.smb,
        smb_name: s.smb_name,
        smb_anonymous: s.smb_anonymous,
      })),
      mode: n.mode,
      bind_ip: n.bind_ip,
      bind_ip_overlay: n.bind_ip_overlay,
      protocols: [n.protocols.http, n.protocols.https, n.protocols.webdav, n.protocols.ftp, n.protocols.tftp, n.protocols.smb],
      ports: [port(n.ports.web), port(n.ports.ftp), port(n.ports.tftp)],
      password: n.password.trim(),
      ftp_user: n.ftp_user.trim(),
      ftp_password: n.ftp_password.trim(),
      mcp: [n.mcp.enabled, n.mcp.allow_lan, n.mcp.allow_overlay],
      share_enabled: n.share_enabled,
    };
  }

  function setValue(el, value) {
    if (!el) return;
    if (document.activeElement === el) return;
    if (el.value !== value) el.value = value;
  }

  function setIcon(useEl, iconId) {
    if (useEl) useEl.setAttribute('href', '#' + iconId);
  }

  function setButtonBusy(btn, busyFlag, labelEl, busyText) {
    if (!btn) return;
    btn.classList.toggle('is-busy', !!busyFlag);
    if (labelEl) {
      if (!btn.dataset.idleLabel) btn.dataset.idleLabel = labelEl.textContent;
      labelEl.textContent = busyFlag ? busyText : btn.dataset.idleLabel;
    }
  }

  // ---------------------------------------------------------------- 提示与横幅

  const alerts = new Map();

  function addAlert(kind, title, text, id) {
    const key = id || kind + ':' + title;
    const sig = kind + '|' + title + '|' + text;
    const existing = alerts.get(key);
    if (existing && existing.sig === sig) return;
    alerts.set(key, { kind: kind, title: title, text: text, sig: sig });
    renderAlerts();
  }

  function removeAlert(id) {
    if (alerts.delete(id)) renderAlerts();
  }

  function renderAlerts() {
    const area = $('#alertArea');
    if (!area) return;
    area.textContent = '';
    alerts.forEach(function (a, id) {
      const el = document.createElement('div');
      el.className = 'alert is-' + a.kind;
      const iconId = a.kind === 'error' ? 'i-alert' : a.kind === 'success' ? 'i-check' : 'i-info';
      el.innerHTML =
        '<svg class="icon"><use href="#' + iconId + '"/></svg>' +
        '<div class="alert-body"></div>' +
        '<button type="button" class="alert-close" aria-label="关闭提示"><svg class="icon"><use href="#i-x"/></svg></button>';
      const body = el.querySelector('.alert-body');
      if (a.title) {
        const b = document.createElement('b');
        b.textContent = a.title;
        body.appendChild(b);
      }
      const span = document.createElement('span');
      span.textContent = a.text;
      body.appendChild(span);
      el.querySelector('.alert-close').addEventListener('click', function () {
        removeAlert(id);
      });
      area.appendChild(el);
    });
  }

  function toast(message, kind, ms) {
    const stack = $('#toastStack');
    if (!stack || !message) return;
    kind = kind || 'info';
    const el = document.createElement('div');
    el.className = 'toast is-' + kind;
    const iconId = kind === 'error' ? 'i-alert' : kind === 'warn' ? 'i-alert' : kind === 'success' ? 'i-check' : 'i-info';
    el.innerHTML = '<svg class="icon"><use href="#' + iconId + '"/></svg><span></span>';
    el.querySelector('span').textContent = message;
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstElementChild);
    setTimeout(function () {
      el.classList.add('is-leaving');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 240);
    }, ms || 3200);
  }

  function handleApiError(err, title) {
    if (!(err instanceof ApiError)) {
      err = new ApiError((err && err.message) || String(err), 'error', 0);
    }
    if (err.status === 401) {
      onTokenDead();
      return;
    }
    addAlert('error', title || '操作未完成', err.message, 'last-error');
    toast(err.message, 'error', 4600);
  }

  // ---------------------------------------------------------------- 复制

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    let ok = false;
    try {
      ta.select();
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(ta);
    if (!ok) throw new Error('copy failed');
  }

  async function copyText(text, okMessage) {
    if (!text) return;
    try {
      if (navigator.clipboard && window.isSecureContext !== false) {
        await navigator.clipboard.writeText(text);
      } else {
        fallbackCopy(text);
      }
      toast(okMessage || '已复制到剪贴板', 'success', 2200);
    } catch (err) {
      let done = false;
      try {
        fallbackCopy(text);
        done = true;
      } catch (err2) {
        done = false;
      }
      if (!done) {
        // 浏览器拒绝剪贴板权限时，交给本机后端直接写入 Windows 剪贴板
        try {
          await api('/api/copy-link', { method: 'POST', body: { text: String(text) }, timeout: 8000 });
          done = true;
        } catch (err3) {
          done = false;
        }
      }
      if (done) toast(okMessage || '已复制到剪贴板', 'success', 2200);
      else toast('复制失败，请手动选中文本复制', 'error');
    }
  }

  // ---------------------------------------------------------------- 运行状态

  let status = null;       // 服务端最近一次状态
  let draft = null;        // 可编辑的配置草稿
  let net = null;          // 网卡列表
  let netLoaded = false;   // 是否已完成首次网卡扫描
  let dirty = false;
  let busy = null;         // null | 'save' | 'toggle' | 'firewall' | 'autostart' | 'share:<id>'
  let picking = null;      // 正在选择文件夹的 share id
  let permFocusId = '';    // 权限与安全当前正在设置的文件夹 id
  let tokenDead = false;
  let exited = false;
  let polling = false;
  let logsPolling = false;
  let epoch = 0;           // 写操作开始后自增，用于丢弃过期的状态轮询结果
  let activeSection = 'overview';
  let qrSelection = '';
  let qrRendered = '';
  let pwVisible = false;
  let ftpPwVisible = false;
  let failCount = 0;
  let logsLoaded = false;
  let autostartBusy = false;
  const shareDom = new Map();  // share id -> DOM 引用（避免输入时丢焦点）

  function findShare(id) {
    return draft && draft.shares ? (draft.shares.find((s) => s.id === id) || null) : null;
  }

  function statusShare(id) {
    const list = status && Array.isArray(status.shares) ? status.shares : [];
    return list.find((s) => s.id === id) || null;
  }

  // ---------------------------------------------------------------- 草稿校验

  function computeErrors() {
    const errs = {};
    if (!draft) return errs;

    if (!draft.shares.length) {
      errs.shares_empty = '请至少添加一个要共享的文件夹';
    }
    const seenFolders = new Set();
    const seenNames = new Set();
    draft.shares.forEach(function (sh, idx) {
      const key = 'share:' + idx + ':';
      const folder = sh.folder.trim();
      if (!folder) {
        errs[key + 'folder'] = '请选择或填写要共享的文件夹路径';
      } else if (/[\u0000-\u001f]/.test(folder)) {
        errs[key + 'folder'] = '文件夹路径包含非法字符';
      } else {
        const fkey = folder.replace(/[\\/]+$/, '').toLowerCase();
        if (seenFolders.has(fkey)) errs[key + 'folder'] = '同一个文件夹不能重复添加';
        seenFolders.add(fkey);
      }
      if (!sh.web && !sh.smb) {
        errs[key + 'method'] = '至少勾选一种共享方式：网页/WebDAV/FTP 或 SMB';
      }
      if (sh.smb && draft.protocols.smb && sh.smb_name) {
        const name = sh.smb_name.trim();
        const nkey = name.toLowerCase();
        if (name.length > 80) errs[key + 'smb_name'] = 'SMB 共享名最长 80 个字符';
        else if (SMB_NAME_BAD.test(name)) errs[key + 'smb_name'] = 'SMB 共享名不能包含 \\ / : * ? " < > | 等字符';
        else if (name === '.' || name === '..' || name.endsWith('.')) errs[key + 'smb_name'] = 'SMB 共享名不能是 . 或 ..，也不能以句点结尾';
        else if (seenNames.has(nkey)) errs[key + 'smb_name'] = 'SMB 共享名重复：「' + name + '」已被其他文件夹使用';
        seenNames.add(nkey);
      }
      if (sh.web || sh.smb) {
        const perms = sh.permissions;
        if (!perms.length) errs[key + 'perms'] = '请至少选择一项权限（建议“浏览与下载”或“上传文件”）';
        else if (perms.indexOf('r') === -1 && perms.indexOf('w') === -1) {
          errs[key + 'perms'] = '权限组合无效：请至少选择“浏览与下载”或“上传文件”';
        }
      }
    });

    if (netLoaded && net && Array.isArray(net.adapters)) {
      const lanList = net.adapters.filter((a) => a.kind === 'lan');
      const overList = net.adapters.filter((a) => a.kind === 'overlay');
      if (draft.mode === 'both') {
        if (!lanList.length) {
          errs.adapter = '未检测到可用的局域网网卡，无法同时开启局域网与组网，请检查本机网络连接后重新扫描';
        } else if (!overList.length) {
          errs.adapter = '尚未检测到组网网卡，无法同时开启局域网与组网；请先安装并登录组网工具后重新扫描，或改用局域网共享';
        } else if (draft.bind_ip && !lanList.some((a) => a.ip === draft.bind_ip)) {
          errs.adapter = '局域网网卡 ' + draft.bind_ip + ' 当前不可用，请在“局域网网卡”中重新选择';
        } else if (draft.bind_ip_overlay && !overList.some((a) => a.ip === draft.bind_ip_overlay)) {
          errs.adapter = '组网网卡 ' + draft.bind_ip_overlay + ' 当前不可用，请在“组网网卡”中重新选择';
        }
      } else {
        const list = draft.mode === 'overlay' ? overList : lanList;
        if (!list.length) {
          errs.adapter = draft.mode === 'overlay'
            ? '尚未检测到组网网卡，请先安装并登录组网工具后重新扫描，或改用局域网共享'
            : '未检测到可用的局域网网卡，请检查本机网络连接后重新扫描';
        } else if (draft.bind_ip && !list.some((a) => a.ip === draft.bind_ip)) {
          errs.adapter = '网卡 ' + draft.bind_ip + ' 当前不可用，请在“使用的网卡”中重新选择';
        }
      }
    }

    const p = draft.protocols;
    if (!p.http && !p.https && !p.webdav && !p.ftp && !p.tftp && !p.smb) {
      errs.protocols = '至少需要开启一种共享协议';
    } else if (p.webdav && !p.http && !p.https) {
      errs.protocols = 'WebDAV 需要同时开启 HTTP 或 HTTPS';
    }
    if (p.smb && !draft.shares.some((s) => s.enabled && s.smb)) {
      errs.protocols = '已开启 SMB，但还没有任何启用的文件夹勾选“SMB 网络共享”';
    } else if (WEB_PROTOS.some((k) => p[k]) && !draft.shares.some((s) => s.enabled && s.web)) {
      errs.protocols = '已开启网页 / WebDAV / FTP 协议，但还没有任何启用的文件夹勾选“网页 / WebDAV / FTP”';
    }

    const portDefs = [
      ['web', '网页 / WebDAV 端口', 'portWeb'],
      ['ftp', 'FTP 端口', 'portFtp'],
      ['tftp', 'TFTP 端口', 'portTftp'],
    ];
    portDefs.forEach(function (def) {
      const v = draft.ports[def[0]];
      if (!Number.isInteger(v) || v < 1024 || v > 65535) {
        errs[def[2]] = def[1] + '必须是 1024–65535 之间的整数';
      }
    });

    const active = [];
    if (p.http || p.https || p.webdav) active.push(['web', '网页 / WebDAV']);
    if (p.ftp) active.push(['ftp', 'FTP']);
    if (p.tftp) active.push(['tftp', 'TFTP']);
    if (active.length) {
      const seen = new Map();
      active.forEach(function (item) {
        const v = draft.ports[item[0]];
        if (!Number.isInteger(v) || errs.portGeneral) return;
        if (seen.has(v)) {
          errs.portGeneral = item[1] + '与' + seen.get(v) + '的端口号不能相同（' + v + '）';
        } else {
          seen.set(v, item[1]);
        }
      });
      if (!errs.portGeneral && (p.ftp || p.tftp)) {
        active.forEach(function (item) {
          const v = draft.ports[item[0]];
          if (!errs.portGeneral && Number.isFinite(v) && v >= PASSIVE_START && v <= PASSIVE_END) {
            errs.portGeneral = item[1] + '端口 ' + v + ' 与 FTP/TFTP 被动端口范围 ' + PASSIVE_START + '–' + PASSIVE_END + ' 冲突，请换一个端口（例如 3923 / 3921 / 3969）';
          }
        });
      }
      if (!errs.portGeneral) {
        active.forEach(function (item) {
          const v = draft.ports[item[0]];
          if (!errs.portGeneral && v === PANEL_PORT) {
            errs.portGeneral = item[1] + '端口 ' + v + ' 与管理面板端口冲突，请换一个端口';
          }
        });
      }
      if (!errs.portGeneral && p.smb) {
        active.forEach(function (item) {
          const v = draft.ports[item[0]];
          if (!errs.portGeneral && v === SMB_PORT) {
            errs.portGeneral = 'SMB 固定使用 TCP ' + SMB_PORT + ' 端口，' + item[1] + '端口不能也设为 ' + SMB_PORT + '，请改用其他端口';
          }
        });
      }
    }

    const pw = draft.password;
    if (pw) {
      const t = pw.trim();
      if (/[\u0000-\u001f\u007f]/.test(pw)) errs.password = '访问密码不能包含换行或控制字符';
      else if (t.length < 4) errs.password = '访问密码至少需要 4 个字符';
      else if (t.length > 128) errs.password = '访问密码不能超过 128 个字符';
    }

    const fu = draft.ftp_user.trim();
    if (fu) {
      if (!/^[A-Za-z0-9._@-]{1,64}$/.test(fu)) errs.ftpUser = 'FTP 用户名只能包含字母、数字、点、下划线、@ 和连字符，且不超过 64 个字符';
      else if (fu.toLowerCase() === 'share' || fu.toLowerCase() === 'anonymous') errs.ftpUser = 'FTP 用户名不能使用保留名称 share 或 anonymous，请换一个';
    }
    if (fu) {
      const fp = draft.ftp_password;
      const t = fp.trim();
      if (!t) errs.ftpPassword = '启用 FTP 独立账号时，请填写 FTP 密码（或点击「随机生成」）';
      else if (/[\u0000-\u001f\u007f]/.test(fp)) errs.ftpPassword = 'FTP 密码不能包含换行或控制字符';
      else if (t.length < 4) errs.ftpPassword = 'FTP 密码至少需要 4 个字符';
      else if (t.length > 128) errs.ftpPassword = 'FTP 密码不能超过 128 个字符';
    }
    return errs;
  }

  function computeDirty() {
    if (!draft || !status || !status.config) return false;
    return JSON.stringify(cfgForCompare(draft)) !== JSON.stringify(cfgForCompare(status.config));
  }

  function onDraftChanged() {
    if (!draft) return;
    dirty = computeDirty();
    renderAll();
  }

  function buildPayload() {
    return {
      shares: draft.shares.map(function (s) {
        return {
          id: s.id,
          folder: s.folder.trim(),
          enabled: !!s.enabled,
          permissions: canonicalPerms(s.permissions),
          web: !!s.web,
          smb: !!s.smb,
          smb_name: s.smb_name.trim(),
          smb_anonymous: !!s.smb_anonymous,
        };
      }),
      mode: draft.mode,
      bind_ip: draft.bind_ip || '',
      bind_ip_overlay: draft.mode === 'both' ? (draft.bind_ip_overlay || '') : '',
      protocols: {
        http: !!draft.protocols.http,
        https: !!draft.protocols.https,
        webdav: !!draft.protocols.webdav,
        ftp: !!draft.protocols.ftp,
        tftp: !!draft.protocols.tftp,
        smb: !!draft.protocols.smb,
      },
      ports: { web: draft.ports.web, ftp: draft.ports.ftp, tftp: draft.ports.tftp },
      password: draft.password.trim(),
      ftp_user: draft.ftp_user.trim(),
      ftp_password: draft.ftp_password.trim(),
      mcp: normalizeMcp(draft.mcp),
      share_enabled: !!draft.share_enabled,
    };
  }

  function focusFirstError(errs) {
    // 字段 -> 所在左侧目录分区；出错时自动切到对应页面再聚焦
    const order = [
      ['shares_empty', '#btnAddShare', 'share'],
      ['adapter', '#adapterSelect', 'share'],
      ['portWeb', '#portWeb', 'protocols'],
      ['portFtp', '#portFtp', 'protocols'],
      ['portTftp', '#portTftp', 'protocols'],
      ['protocols', 'input[data-proto-toggle]', 'protocols'],
      ['password', '#passwordInput', 'access'],
      ['ftpUser', '#ftpUserInput', 'access'],
      ['ftpPassword', '#ftpPasswordInput', 'access'],
    ];
    for (let i = 0; i < order.length; i++) {
      if (errs[order[i][0]]) {
        const secId = order[i][2];
        if (secId && secId !== activeSection) setActiveSection(secId, true);
        const el = $(order[i][1]);
        if (el && !el.disabled) {
          try { el.focus(); } catch (e) { /* ignore */ }
          return;
        }
      }
    }
    // 单个文件夹的错误：自动定位到该卡片并聚焦出错输入框
    const keys = Object.keys(errs);
    for (let i = 0; i < keys.length; i++) {
      const m = /^share:(\d+):(.+)$/.exec(keys[i]);
      if (!m) continue;
      const idx = Number(m[1]);
      const field = m[2];
      const sh = draft.shares[idx];
      if (!sh) continue;
      const dom = shareDom.get(sh.id);
      if (!dom) continue;
      const secId = field === 'perms' ? 'access' : 'share';
      if (secId !== activeSection) setActiveSection(secId, true);
      if (field === 'perms') {
        permFocusId = sh.id;
        renderPermsUi(errs);
        const el = $('#permShareSelect');
        if (el) try { el.focus(); } catch (e) { /* ignore */ }
        return;
      }
      const target = dom.fields[field] || dom.root;
      if (dom.root.scrollIntoView) {
        try { dom.root.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* ignore */ }
      }
      if (target && target.focus) {
        try { target.focus(); } catch (e) { /* ignore */ }
      }
      return;
    }
  }

  // ---------------------------------------------------------------- 服务端状态应用

  function applyServerStatus(st, opts) {
    opts = opts || {};
    if (!st || !st.config) return;
    const prev = status;
    const prevSig = prev && prev.config ? JSON.stringify(cfgForCompare(prev.config)) : '';
    const serverSig = JSON.stringify(cfgForCompare(st.config));
    status = st;

    if (!draft || opts.force || !dirty) {
      draft = normalizeCfg(st.config);
      dirty = false;
    } else if (prev && serverSig !== prevSig) {
      addAlert('info', '配置已在其他地方更新', '检测到已保存的配置发生了变化；本页仍保留你尚未保存的修改，保存时将以本页内容为准。', 'cfg-changed');
    }
    if (opts.force) removeAlert('cfg-changed');

    if (draft.shares.length && !draft.shares.some((s) => s.id === permFocusId)) {
      permFocusId = draft.shares[0].id;
    } else if (!draft.shares.length) {
      permFocusId = '';
    }

    if (st.state === 'error' && st.error) {
      addAlert('error', '共享服务启动失败', st.error, 'svc-error');
    } else {
      removeAlert('svc-error');
    }

    if (!opts.silentTransition && prev && prev.state !== st.state) {
      if (prev.state === 'starting' && st.state === 'running') toast('共享已启动', 'success');
      else if (prev.state === 'running' && st.state === 'stopped') toast('共享已停止', 'info');
      else if (st.state === 'error') toast('共享启动失败：' + (st.error || '未知错误'), 'error', 5000);
    }
    renderAll();
  }

  function onTokenDead() {
    if (tokenDead) return;
    tokenDead = true;
    addAlert('error', '管理页面已失效', '面板令牌无效或面板已重启。请关闭此页面，从系统托盘的“打开管理面板”重新进入。', 'token-dead');
    updateServiceControls();
  }

  function onPanelDisconnected() {
    failCount += 1;
    const pill = $('#statusPill');
    if (pill) pill.className = 'status-pill is-error';
    const txt = $('#statusText');
    if (txt) txt.textContent = '无法连接面板';
    if (failCount >= 2) {
      addAlert('error', '与管理面板服务的连接中断', '请确认右下角托盘的 CopyParty 面板 仍在运行；若面板已退出，可从开始菜单重新打开。', 'panel-lost');
      if (!exited) {
        const layer = $('#exitLayer');
        if (layer) layer.hidden = false;
        const btn = $('#btnExitReload');
        if (btn) btn.hidden = false;
      }
    }
  }

  function onPanelConnected() {
    if (failCount > 0) removeAlert('panel-lost');
    failCount = 0;
    if (!exited) {
      const layer = $('#exitLayer');
      if (layer && !layer.hidden) layer.hidden = true;
    }
  }

  // ---------------------------------------------------------------- 渲染：顶栏

  function updateServiceControls() {
    if (!status) return;
    const st = status.state;
    const pill = $('#statusPill');
    const text = $('#statusText');
    const map = {
      stopped: ['is-stopped', '已停止'],
      starting: ['is-starting', '正在启动…'],
      running: ['is-running', '运行中'],
      error: ['is-error', '启动失败'],
    };
    const info = map[st] || ['is-stopped', st || '未知'];
    if (pill) pill.className = 'status-pill ' + info[0];
    if (text) text.textContent = info[1];

    const toggle = $('#btnToggleService');
    const toggleLabel = $('#toggleLabel');
    if (toggle && toggleLabel) {
      let label = '启动共享';
      let icon = 'i-play';
      let disabled = !!busy || tokenDead || exited;
      if (st === 'running') {
        label = '停止共享';
        icon = 'i-stop';
      } else if (st === 'starting') {
        label = '正在启动…';
        icon = 'i-clock';
        disabled = true;
      } else if (busy === 'save') {
        disabled = true;
      }
      toggleLabel.textContent = label;
      setIcon(toggle.querySelector('use'), icon);
      toggle.disabled = disabled;
      toggle.classList.toggle('is-busy', busy === 'toggle');
      toggle.title = st === 'running' ? '停止共享服务' : '启动共享服务';
    }

    const save = $('#btnSave');
    const saveLabel = $('#saveLabel');
    if (save && saveLabel) {
      saveLabel.textContent = busy === 'save' ? '正在应用…' : '保存并应用';
      save.disabled = !!busy || tokenDead || exited;
      save.classList.toggle('is-busy', busy === 'save');
      save.classList.toggle('is-dirty', dirty && busy !== 'save');
      save.title = dirty ? '有未保存的修改，点击保存并应用' : '保存当前配置并应用到共享服务';
    }
    const badge = $('#dirtyBadge');
    if (badge) badge.hidden = !dirty;
  }

  // ---------------------------------------------------------------- 渲染：总览

  function expectedUrl(cfg, bindIp) {
    const p = cfg.protocols;
    const port = cfg.ports.web;
    if (p.http) return 'http://' + bindIp + ':' + port + '/';
    if (p.https) return 'https://' + bindIp + ':' + port + '/';
    if (p.ftp) return 'ftp://' + bindIp + ':' + cfg.ports.ftp + '/';
    if (p.tftp) return 'tftp://' + bindIp + ':' + cfg.ports.tftp + '/';
    if (p.smb) {
      const sh = cfg.shares.find((s) => s.enabled && s.smb) || cfg.shares.find((s) => s.smb);
      return sh ? 'smb://' + bindIp + '/' + (sh.smb_name || 'CopyParty') : '—';
    }
    return '—';
  }

  function renderOverview() {
    if (!draft || !status) return;
    const st = status.state;
    const active = status.active;
    const hero = $('#heroCard');
    hero.classList.toggle('is-stopped', st === 'stopped');
    hero.classList.toggle('is-error', st === 'error');

    const mode = st === 'running' && active ? active.mode : draft.mode;
    const chip = $('#heroModeChip');
    chip.classList.toggle('is-overlay', modeUsesOverlay(mode));
    setIcon(chip.querySelector('use'), mode === 'overlay' ? 'i-globe' : mode === 'both' ? 'i-network' : 'i-wifi');
    const chipText = chip.querySelector('span');
    if (chipText) chipText.textContent = modeLabel(mode);

    const running = st === 'running';
    const shownCfg = running ? status.config : draft;
    const enabledShares = shownCfg.shares.filter((s) => s.enabled);
    const protoText = protoLabel(shownCfg.protocols);
    const webCount = enabledShares.filter((s) => s.web).length;
    const smbCount = enabledShares.filter((s) => s.smb).length;

    let eyebrow = 'SHARE OVERVIEW';
    let title = '';
    let desc = '';
    let url = '—';

    if (running) {
      eyebrow = 'SHARING NOW';
      if (enabledShares.length === 1) title = '正在共享「' + folderTitle(enabledShares[0].folder) + '」';
      else title = '正在共享 ' + enabledShares.length + ' 个文件夹';
      url = (status.endpoints[0] && status.endpoints[0].url) || '—';
      const where = active ? (active.bind_display || active.bind_name + '（' + active.bind_ip + '）') : '当前网卡';
      let accessNote = shownCfg.password ? '访问前需要输入密码。' : '当前未设置访问密码。';
      if (smbCount && !shownCfg.password) {
        accessNote = webCount
          ? '未设置访问密码；SMB 使用本机 Windows 账户登录。'
          : '仅 SMB 原生共享，使用本机 Windows 账户登录（按文件夹可单独允许匿名）。';
      }
      const methods = [];
      if (webCount) methods.push(webCount + ' 个走网页 / WebDAV');
      if (smbCount) methods.push(smbCount + ' 个走 SMB');
      desc = '通过 ' + protoText + ' 访问 ' + where + '：' + (methods.join('，') || '暂无启用的文件夹') + '。' + accessNote;
    } else if (st === 'starting') {
      eyebrow = 'STARTING';
      title = '正在启动共享服务…';
      desc = active ? '正在监听 ' + (active.bind_display || active.bind_name + '（' + active.bind_ip + '）') + '，稍等片刻。' : '正在启动共享服务，稍等片刻。';
      url = active && active.bind_ip ? expectedUrl(status.config, active.bind_ip) : '—';
    } else if (st === 'error') {
      eyebrow = 'START FAILED';
      title = '共享服务启动失败';
      desc = status.error || '共享服务未能启动，请查看运行日志或调整配置后重试。';
      url = '—';
    } else {
      eyebrow = 'PAUSED';
      if (enabledShares.length === 1) {
        title = '准备共享「' + folderTitle(enabledShares[0].folder) + '」';
        desc = '当前共享已停止。点击右上角的“启动共享”即可恢复。';
      } else if (enabledShares.length > 1) {
        title = '准备共享 ' + enabledShares.length + ' 个文件夹';
        desc = '当前共享已停止。点击右上角的“启动共享”即可恢复。';
      } else {
        title = '还没有设置共享内容';
        desc = '先在“共享内容”里添加文件夹并选择共享方式，再点击右上角的“启动共享”。';
      }
      url = '—';
    }

    $('#heroEyebrow').textContent = eyebrow;
    $('#heroTitle').textContent = title;
    $('#heroDesc').textContent = desc;
    const heroUrl = $('#heroUrl');
    heroUrl.textContent = url;
    heroUrl.title = url;

    $('#btnCopyUrl').disabled = !running || !(status.endpoints[0] && status.endpoints[0].url);
    $('#btnOpenShare').disabled = !running;
    $('#btnCopyInfoHero').disabled = !(running && status.share_info);

    $('#statProtocols').textContent = protoText;
    let scopeText = modeLabel(draft.mode);
    if (running && active) scopeText = active.bind_display || (active.bind_name + ' · ' + active.bind_ip);
    const statScope = $('#statScope');
    statScope.textContent = scopeText;
    statScope.title = scopeText;
    $('#statPassword').textContent = shownCfg.password ? '已启用' : '未启用';
    $('#statUptime').textContent = running ? fmtUptime(status.uptime_sec) : '—';

    // 二维码状态角标
    const live = $('#qrLive');
    const liveText = $('#qrLiveText');
    if (live && liveText) {
      let cls = 'qr-live';
      let txt = '等待启动';
      if (running) { cls += ' is-live'; txt = '已就绪'; }
      else if (st === 'starting') { txt = '启动中'; }
      else if (st === 'error') { cls += ' is-error'; txt = '不可用'; }
      live.className = cls;
      liveText.textContent = txt;
    }
  }

  // ---------------------------------------------------------------- 渲染：二维码

  function buildQrSvg(text) {
    // qrcode-generator：类型 0 表示自动选择版本，纠错等级 M
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 3;
    const total = n + quiet * 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += 'M' + (c + quiet) + ' ' + (r + quiet) + 'h1v1h-1z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img" aria-label="共享链接二维码"><rect width="' + total + '" height="' + total + '" fill="#ffffff"/><path d="' + d + '" fill="#0b1324"/></svg>';
  }

  function renderQr() {
    const list = status && status.running ? (status.qr_endpoints || []) : [];
    const sel = $('#qrSelect');
    const box = $('#qrBox');
    const placeholder = $('#qrPlaceholder');
    const urlText = $('#qrUrlText');
    const btnCopy = $('#btnCopyQr');
    if (!sel || !box || !placeholder) return;

    const sig = list.map((e) => e.id + '|' + e.label + '|' + e.url).join('\n');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.textContent = '';
      if (!list.length) {
        sel.appendChild(new Option('暂无可用连接', ''));
      } else {
        list.forEach(function (e) {
          sel.appendChild(new Option(e.label, e.id));
        });
      }
    }
    if (!list.length) {
      qrSelection = '';
    } else if (!list.some((e) => e.id === qrSelection)) {
      qrSelection = list[0].id;
    }
    sel.disabled = !list.length || tokenDead;
    if (list.length && sel.value !== qrSelection) sel.value = qrSelection;

    const current = list.find((e) => e.id === qrSelection) || null;
    const url = current ? current.url : '';
    if (urlText) {
      urlText.textContent = url || '—';
      urlText.title = url || '';
    }
    if (btnCopy) btnCopy.disabled = !url;

    const phText = placeholder.querySelector('span');
    if (phText) {
      if (!list.length && status && status.running) phText.textContent = '当前已启用协议不支持扫码，请到“连接与分享”复制地址';
      else if (status && status.state === 'error') phText.textContent = '启动失败，暂无二维码';
      else phText.textContent = '启动共享后生成二维码';
    }

    placeholder.hidden = !!url;
    box.hidden = !url;

    if (!url) {
      if (qrRendered) {
        box.textContent = '';
        qrRendered = '';
      }
      return;
    }
    if (qrRendered === url) return;
    try {
      if (typeof qrcode !== 'function') throw new Error('qr lib missing');
      box.innerHTML = buildQrSvg(url);
      qrRendered = url;
    } catch (err) {
      box.textContent = '';
      qrRendered = '';
      placeholder.hidden = false;
      box.hidden = true;
      if (phText) phText.textContent = '二维码生成失败，请直接复制地址';
    }
  }

  // ---------------------------------------------------------------- 渲染：共享文件夹列表

  function createShareCard(sh) {
    const root = document.createElement('article');
    root.className = 'share-item';
    root.dataset.shareId = sh.id;
    root.innerHTML =
      '<div class="share-item-head">' +
        '<span class="share-item-icon"><svg class="icon"><use href="#i-folder"/></svg></span>' +
        '<div class="share-item-titles"><b class="share-item-title"></b><span class="share-item-name mono"></span></div>' +
        '<span class="share-item-state"></span>' +
        '<label class="toggle-inline" title="单独启用或停用此文件夹"><input type="checkbox" data-share-field="enabled"><span class="switch" aria-hidden="true"></span></label>' +
        '<button type="button" class="icon-btn share-del" data-share-action="remove" title="移除此文件夹" aria-label="移除此文件夹"><svg class="icon"><use href="#i-trash"/></svg></button>' +
      '</div>' +
      '<div class="share-item-body">' +
        '<div class="share-path-row">' +
          '<label class="field-label" data-share-label="folder">文件夹路径</label>' +
          '<div class="input-group">' +
            '<input type="text" class="input mono" data-share-field="folder" placeholder="例如 D:\\ 或 D:\\资料" spellcheck="false">' +
            '<button type="button" class="btn btn-soft" data-share-action="pick"><svg class="icon"><use href="#i-folder"/></svg><span data-share-pick-label>选择文件夹</span></button>' +
          '</div>' +
          '<p class="field-hint" data-share-hint="folder"></p>' +
        '</div>' +
        '<div class="share-opts">' +
          '<div class="share-opt-block">' +
            '<span class="field-label">共享方式（可都勾选）</span>' +
            '<div class="method-row">' +
              '<label class="method-chip"><input type="checkbox" data-share-field="web"><span class="method-check" aria-hidden="true"></span><svg class="icon"><use href="#i-globe"/></svg><span>网页 / WebDAV / FTP</span></label>' +
              '<label class="method-chip"><input type="checkbox" data-share-field="smb"><span class="method-check" aria-hidden="true"></span><svg class="icon"><use href="#i-server"/></svg><span>SMB 网络共享</span></label>' +
            '</div>' +
            '<p class="field-hint" data-share-hint="method"></p>' +
          '</div>' +
          '<div class="share-opt-block">' +
            '<label class="field-label" data-share-label="smb_name">SMB 共享名（可选）</label>' +
            '<input type="text" class="input mono" data-share-field="smb_name" placeholder="留空自动生成" maxlength="80" spellcheck="false">' +
            '<p class="field-hint" data-share-hint="smb_name"></p>' +
          '</div>' +
        '</div>' +
        '<label class="share-anon-row" data-share-anon-row>' +
          '<input type="checkbox" data-share-field="smb_anonymous">' +
          '<span class="switch sm" aria-hidden="true"></span>' +
          '<span class="share-anon-text"><b>允许匿名 SMB</b><small>仅可信网络使用；关闭或停止共享时自动恢复系统安全设置</small></span>' +
        '</label>' +
        '<div class="share-perm-line">' +
          '<span class="share-perm-tag">权限</span><span class="share-perm-val" data-share-summary="perms"></span>' +
          '<button type="button" class="link-btn" data-share-action="edit-perms">设置此文件夹权限 →</button>' +
        '</div>' +
      '</div>';

    const q = (sel) => root.querySelector(sel);
    return {
      root: root,
      title: q('.share-item-title'),
      name: q('.share-item-name'),
      state: q('.share-item-state'),
      anonRow: q('[data-share-anon-row]'),
      pickLabel: q('[data-share-pick-label]'),
      fields: {
        enabled: q('input[data-share-field="enabled"]'),
        folder: q('input[data-share-field="folder"]'),
        web: q('input[data-share-field="web"]'),
        smb: q('input[data-share-field="smb"]'),
        smb_name: q('input[data-share-field="smb_name"]'),
        smb_anonymous: q('input[data-share-field="smb_anonymous"]'),
      },
      labels: {
        folder: q('[data-share-label="folder"]'),
        smb_name: q('[data-share-label="smb_name"]'),
      },
      hints: {
        folder: q('[data-share-hint="folder"]'),
        method: q('[data-share-hint="method"]'),
        smb_name: q('[data-share-hint="smb_name"]'),
      },
      perms: q('[data-share-summary="perms"]'),
    };
  }

  function renderShareList(errs) {
    const listEl = $('#shareList');
    if (!listEl || !draft) return;
    const countChip = $('#shareCountChip');
    if (countChip) countChip.textContent = draft.shares.length + ' / ' + MAX_SHARES;
    const summary = $('#shareListSummary');
    if (summary) {
      const enabled = draft.shares.filter((s) => s.enabled).length;
      const web = draft.shares.filter((s) => s.enabled && s.web).length;
      const smb = draft.shares.filter((s) => s.enabled && s.smb).length;
      summary.textContent = draft.shares.length
        ? '共 ' + draft.shares.length + ' 个文件夹，已启用 ' + enabled + ' 个（网页 ' + web + ' 个 · SMB ' + smb + ' 个）'
        : '还没有添加文件夹，点击下方按钮添加';
    }
    const addTop = $('#btnAddShare');
    const addBottom = $('#btnAddShareBottom');
    const maxed = draft.shares.length >= MAX_SHARES;
    [addTop, addBottom].forEach(function (btn) {
      if (!btn) return;
      btn.disabled = maxed || !!busy || tokenDead || exited;
      const span = btn.querySelector('span');
      if (span) span.textContent = maxed ? '已达上限（' + MAX_SHARES + '）' : '添加文件夹';
    });

    // 同步 DOM 数量与顺序
    const wanted = draft.shares.map((s) => s.id);
    const existing = $$('.share-item', listEl).map((el) => el.dataset.shareId);
    if (existing.join('|') !== wanted.join('|')) {
      const map = new Map();
      $$('.share-item', listEl).forEach((el) => map.set(el.dataset.shareId, el));
      listEl.textContent = '';
      shareDom.clear();
      draft.shares.forEach(function (sh) {
        const dom = createShareCard(sh);
        shareDom.set(sh.id, dom);
        listEl.appendChild(dom.root);
      });
    } else {
      draft.shares.forEach(function (sh) {
        if (!shareDom.has(sh.id)) {
          const dom = createShareCard(sh);
          shareDom.set(sh.id, dom);
        }
      });
    }

    const blocked = tokenDead || exited;
    draft.shares.forEach(function (sh, idx) {
      const dom = shareDom.get(sh.id);
      if (!dom) return;
      const key = 'share:' + idx + ':';
      const ss = statusShare(sh.id);
      const active = status && status.running && ss && (ss.web_active || ss.smb_active);
      dom.title.textContent = folderTitle(sh.folder) + (sh.enabled ? '' : '（已停用）');
      dom.name.textContent = sh.folder || '未选择路径';
      dom.root.classList.toggle('is-disabled-item', !sh.enabled);
      dom.root.classList.toggle('is-active-item', !!active);
      dom.root.classList.toggle('has-error', !!(errs[key + 'folder'] || errs[key + 'method'] || errs[key + 'smb_name']));

      const tags = [];
      if (!sh.enabled) tags.push('已停用');
      else if (active) {
        if (ss.web_active) tags.push('网页已生效');
        if (ss.smb_active) tags.push('SMB 已生效');
      }
      dom.state.textContent = tags.join(' · ') || (status && status.running ? '未生效' : '未启动');
      dom.state.className = 'share-item-state' + (active ? ' is-live' : '');

      dom.fields.enabled.checked = sh.enabled;
      dom.fields.enabled.disabled = blocked || busy === 'save';
      setValue(dom.fields.folder, sh.folder);
      dom.fields.folder.disabled = blocked || picking === sh.id;
      dom.fields.folder.classList.toggle('is-invalid', !!errs[key + 'folder']);
      dom.fields.web.checked = sh.web;
      dom.fields.web.disabled = blocked;
      dom.fields.smb.checked = sh.smb;
      dom.fields.smb.disabled = blocked;
      setValue(dom.fields.smb_name, sh.smb_name);
      dom.fields.smb_name.disabled = blocked;
      dom.fields.smb_name.classList.toggle('is-invalid', !!errs[key + 'smb_name']);
      dom.fields.smb_anonymous.checked = sh.smb_anonymous;
      dom.fields.smb_anonymous.disabled = blocked;

      const smbOn = sh.smb && draft.protocols.smb;
      dom.labels.smb_name.classList.toggle('is-inactive', !smbOn);
      dom.anonRow.classList.toggle('is-inactive', !smbOn);
      const nameHint = dom.hints.smb_name;
      if (errs[key + 'smb_name']) {
        nameHint.className = 'field-error';
        nameHint.textContent = errs[key + 'smb_name'];
      } else if (smbOn && sh.smb_name) {
        nameHint.className = 'field-hint';
        nameHint.textContent = 'SMB 地址：smb://<IP>/' + sh.smb_name;
      } else if (smbOn) {
        nameHint.className = 'field-hint';
        nameHint.textContent = '留空将自动按目录名生成（根目录如 CopyParty-D）；不能与其他文件夹重名。';
      } else {
        nameHint.className = 'field-hint';
        nameHint.textContent = '勾选「SMB 网络共享」后生效。';
      }

      const folderHint = dom.hints.folder;
      if (errs[key + 'folder']) {
        folderHint.className = 'field-error';
        folderHint.textContent = errs[key + 'folder'];
      } else if (ss && !ss.folder_exists && status && status.running) {
        folderHint.className = 'field-error';
        folderHint.textContent = '该文件夹当前不存在，请检查路径或磁盘是否已连接';
      } else if (sh.folder && /^[A-Za-z]:\\?$/.test(sh.folder.trim())) {
        folderHint.className = 'field-hint is-ok';
        folderHint.textContent = '整个磁盘根目录，SMB 共享会自动使用规范根路径（如 D:\\）。';
      } else {
        folderHint.className = 'field-hint';
        folderHint.textContent = '可直接粘贴路径（含磁盘根目录），或点右侧按钮选择。';
      }

      const methodHint = dom.hints.method;
      if (errs[key + 'method']) {
        methodHint.className = 'field-error';
        methodHint.textContent = errs[key + 'method'];
      } else {
        methodHint.className = 'field-hint';
        methodHint.textContent = sh.web && sh.smb
          ? '两种方式同时提供，各自独立设置权限与连接地址。'
          : sh.web
            ? '仅走网页 / WebDAV / FTP，由 copyparty 内核提供。'
            : '仅走 Windows 原生 SMB，不依赖 copyparty 进程。';
      }

      dom.perms.textContent = describePerms(sh.permissions) + (sh.smb && draft.protocols.smb
        ? ' · SMB ' + (sh.permissions.some((p) => ['w', 'm', 'd'].indexOf(p) !== -1) ? '读写' : '只读')
        : '');
      dom.perms.classList.toggle('is-error-text', !!errs[key + 'perms']);

      if (dom.pickLabel) dom.pickLabel.textContent = picking === sh.id ? '请在弹出的窗口中选择…' : '选择文件夹';
      const pickBtn = dom.root.querySelector('[data-share-action="pick"]');
      if (pickBtn) {
        pickBtn.disabled = blocked || picking === sh.id || busy === 'save';
        pickBtn.classList.toggle('is-busy', picking === sh.id);
      }
      const delBtn = dom.root.querySelector('[data-share-action="remove"]');
      if (delBtn) delBtn.disabled = blocked || busy === 'save';
    });

    if (errs.shares_empty) {
      const chip = $('#shareCountChip');
      if (chip) chip.classList.add('is-invalid');
    } else {
      const chip = $('#shareCountChip');
      if (chip) chip.classList.remove('is-invalid');
    }
  }

  // ---------------------------------------------------------------- 渲染：表单区

  function fetchAdapterList(kind) {
    const adapters = net && Array.isArray(net.adapters) ? net.adapters : [];
    return adapters.filter((a) => a.kind === kind);
  }

  function fillAdapterSelect(sel, list, cur, kind, loading, blocked) {
    if (!sel) return;
    const rec = list.find((a) => a.recommended) || list[0] || null;
    const missingBind = cur && !list.some((a) => a.ip === cur) ? cur : '';
    const optSig = [kind, loading ? 'loading' : 'ready', list.map((a) => [a.ip, a.name, a.tag, a.desc].join('~')).join(';'), missingBind].join('|');
    if (sel.dataset.sig !== optSig) {
      sel.dataset.sig = optSig;
      sel.textContent = '';
      if (loading) {
        const o = new Option('正在检测网卡…', '');
        o.disabled = true;
        sel.appendChild(o);
      } else if (!list.length) {
        const o = new Option(kind === 'overlay' ? '未检测到组网网卡' : '未检测到局域网网卡', '');
        o.disabled = true;
        sel.appendChild(o);
      } else {
        sel.appendChild(new Option(rec ? '自动选择（推荐：' + rec.name + ' · ' + rec.ip + '）' : '自动选择可用网卡', ''));
        list.forEach(function (a) {
          let suffix = '';
          if (a.recommended) suffix += ' · 推荐';
          if (a.tag && a.tag !== '局域网') suffix += ' · ' + a.tag;
          sel.appendChild(new Option(a.name + ' · ' + a.ip + suffix, a.ip));
        });
        if (missingBind) sel.appendChild(new Option('原网卡（当前不可用）· ' + missingBind, missingBind));
      }
    }
    if (sel.value !== cur) sel.value = cur;
    if (sel.value !== cur) sel.value = '';
    sel.disabled = loading || !list.length || blocked;
  }

  function adapterTagText(a) {
    return a && a.tag && a.tag !== '局域网' ? ' · ' + a.tag : '';
  }

  function renderAdapterUi(errs) {
    const loading = !netLoaded;
    const both = draft.mode === 'both';
    const blocked = tokenDead || exited;
    const lanList = fetchAdapterList('lan');
    const overList = fetchAdapterList('overlay');
    const primaryKind = draft.mode === 'overlay' ? 'overlay' : 'lan';
    const primaryList = primaryKind === 'overlay' ? overList : lanList;

    const sel = $('#adapterSelect');
    fillAdapterSelect(sel, primaryList, draft.bind_ip, primaryKind, loading, blocked);
    sel.classList.toggle('is-invalid', !!errs.adapter && !both);
    const lbl = $('#adapterLabel');
    if (lbl) lbl.textContent = both ? '局域网网卡' : '使用的网卡';

    const rowOverlay = $('#adapterRowOverlay');
    if (rowOverlay) rowOverlay.hidden = !both;
    const selOverlay = $('#adapterSelectOverlay');
    if (both && selOverlay) {
      fillAdapterSelect(selOverlay, overList, draft.bind_ip_overlay, 'overlay', loading, blocked);
      selOverlay.classList.toggle('is-invalid', !!errs.adapter);
    }

    const overlayEmpty = $('#overlayEmpty');
    if (overlayEmpty) overlayEmpty.hidden = !(netLoaded && modeUsesOverlay(draft.mode) && !overList.length);

    const hint = $('#adapterHint');
    if (loading) {
      hint.className = 'field-hint';
      hint.textContent = '正在检测本机网卡，请稍候…';
    } else if (errs.adapter) {
      hint.className = 'field-error';
      hint.textContent = errs.adapter;
    } else if (both) {
      const lan = lanList.find((a) => a.ip === draft.bind_ip) || lanList.find((a) => a.recommended) || lanList[0] || null;
      const over = overList.find((a) => a.ip === draft.bind_ip_overlay) || overList.find((a) => a.recommended) || overList[0] || null;
      if (lan && over) {
        hint.className = 'field-hint' + (draft.bind_ip || draft.bind_ip_overlay ? ' is-ok' : '');
        hint.textContent = '局域网共享将通过 ' + lan.name + '（' + lan.ip + '）提供访问' + adapterTagText(lan) +
          '；组网共享将通过 ' + over.name + '（' + over.ip + '）提供访问' + adapterTagText(over) + '。两个网卡同时监听。';
      } else {
        hint.className = 'field-hint is-warn';
        hint.textContent = !lanList.length ? '没有发现可用的局域网网卡。' : '没有发现虚拟局域网网卡。';
      }
    } else if (!primaryList.length) {
      hint.className = 'field-hint is-warn';
      hint.textContent = primaryKind === 'overlay' ? '没有发现虚拟局域网网卡。' : '没有发现可用的局域网网卡。';
    } else {
      const cur = primaryList.find((a) => a.ip === draft.bind_ip) || primaryList.find((a) => a.recommended) || primaryList[0];
      const modeText = primaryKind === 'overlay' ? '组网共享' : '局域网共享';
      const tagText = adapterTagText(cur);
      hint.className = 'field-hint' + (draft.bind_ip ? ' is-ok' : '');
      if (cur) {
        hint.textContent = draft.bind_ip
          ? modeText + '将通过 ' + cur.name + '（' + cur.ip + '）对外提供访问' + tagText + '。'
          : '未指定网卡时，' + modeText + '会自动使用推荐网卡：' + cur.name + '（' + cur.ip + '）' + tagText + '。';
      } else {
        hint.className = 'field-hint';
        hint.textContent = '正在检测网卡…';
      }
    }

    $$('.mode-card').forEach(function (card) {
      const on = card.dataset.mode === draft.mode;
      card.classList.toggle('is-active', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderProtoUi(errs) {
    $$('input[data-proto-toggle]').forEach(function (inp) {
      const k = inp.dataset.protoToggle;
      const checked = !!draft.protocols[k];
      inp.checked = checked;
      inp.disabled = tokenDead || exited;
      const card = inp.closest('.proto-card');
      if (card) card.classList.toggle('is-on', checked);
    });
    const warn = $('#protoWarn');
    const msgs = [errs.protocols, errs.portGeneral].filter(Boolean);
    warn.hidden = !msgs.length;
    const span = warn.querySelector('span');
    if (span) span.textContent = msgs.join('；');
  }

  function renderPortsUi(errs) {
    const p = draft.protocols;
    const webActive = p.http || p.https || p.webdav;
    const setField = function (key, fieldSel, inputSel, errKey) {
      const field = $(fieldSel);
      const input = $(inputSel);
      const v = draft.ports[key];
      setValue(input, Number.isFinite(v) ? String(v) : '');
      const invalid = !!errs[errKey];
      input.classList.toggle('is-invalid', invalid);
      if (field) field.classList.toggle('is-disabled', input.disabled);
    };
    const disable = tokenDead || exited;
    $('#portWeb').disabled = !webActive || disable;
    $('#portFtp').disabled = !p.ftp || disable;
    $('#portTftp').disabled = !p.tftp || disable;
    setField('web', '#portFieldWeb', '#portWeb', 'portWeb');
    setField('ftp', '#portFieldFtp', '#portFtp', 'portFtp');
    setField('tftp', '#portFieldTftp', '#portTftp', 'portTftp');
    const smbInput = $('#portSmb');
    const smbField = $('#portFieldSmb');
    if (smbInput) {
      smbInput.value = String(SMB_PORT);
      smbInput.disabled = true;
    }
    if (smbField) smbField.classList.toggle('is-disabled', !p.smb);
  }

  function findPreset(perms) {
    const key = canonicalPerms(perms).join('');
    const presets = (status && status.presets) || [];
    for (let i = 0; i < presets.length; i++) {
      if (canonicalPerms(presets[i].perms).join('') === key) return presets[i].id;
    }
    return '';
  }

  function renderPermsUi(errs) {
    const sel = $('#permShareSelect');
    const sh = findShare(permFocusId) || draft.shares[0] || null;
    if (sel) {
      const sig = draft.shares.map((s) => s.id + '|' + folderTitle(s.folder)).join('\n');
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        sel.textContent = '';
        draft.shares.forEach(function (s, i) {
          sel.appendChild(new Option((i + 1) + '. ' + folderTitle(s.folder) + '（' + (s.folder || '未选路径') + '）', s.id));
        });
      }
      if (sh && sel.value !== sh.id) sel.value = sh.id;
      sel.disabled = !sh || tokenDead || exited;
    }
    const note = $('#permShareNote');
    if (note) {
      if (!sh) note.textContent = '请先在「共享内容」中添加文件夹。';
      else note.textContent = '正在设置「' + folderTitle(sh.folder) + '」的权限 · ' + (sh.folder || '未选路径') + '；每个文件夹的权限相互独立。';
    }

    const perms = sh ? new Set(sh.permissions) : new Set();
    if (perms.has('a') || perms.has('.')) perms.add('r');
    const rLocked = perms.has('a') || perms.has('.');
    $$('#permList input[data-perm]').forEach(function (inp) {
      const k = inp.dataset.perm;
      inp.checked = perms.has(k);
      inp.disabled = !sh || (k === 'r' && rLocked) || tokenDead || exited;
    });
    const activeId = sh ? findPreset(sh.permissions) : '';
    $$('#presetGrid .preset-card').forEach(function (card) {
      const on = card.dataset.preset === activeId;
      card.classList.toggle('is-active', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
      card.disabled = !sh || tokenDead || exited;
    });
    const sum = $('#permSummaryText');
    const permErr = errs['share:' + draft.shares.indexOf(sh) + ':perms'];
    if (permErr) {
      sum.textContent = permErr;
      sum.classList.add('is-error-text');
    } else {
      sum.textContent = sh ? '「' + folderTitle(sh.folder) + '」：' + describePerms(sh.permissions) : '尚未选择文件夹';
      sum.classList.remove('is-error-text');
    }
  }

  function renderPasswordUi(errs) {
    const enabled = draft.password.length > 0;
    const toggle = $('#pwEnabled');
    toggle.checked = enabled;
    toggle.disabled = tokenDead || exited;

    const input = $('#passwordInput');
    if (document.activeElement !== input) input.value = draft.password;
    input.disabled = !enabled || tokenDead || exited;
    input.type = pwVisible ? 'text' : 'password';
    input.classList.toggle('is-invalid', !!errs.password);

    const eye = $('#btnTogglePw');
    eye.disabled = !enabled || tokenDead || exited;
    setIcon(eye.querySelector('use'), pwVisible ? 'i-eye-off' : 'i-eye');
    eye.title = pwVisible ? '隐藏密码' : '显示密码';

    const gen = $('#btnGenPw');
    gen.disabled = tokenDead || exited;

    const extra = $('#pwExtra');
    if (extra) extra.hidden = !(draft.protocols.ftp || draft.protocols.tftp);
    const smbExtra = $('#smbPwExtra');
    if (smbExtra) smbExtra.hidden = !draft.protocols.smb;

    const errEl = $('#pwError');
    errEl.hidden = !errs.password;
    errEl.textContent = errs.password || '';

    const hint = $('#pwHint');
    if (!enabled) {
      hint.className = 'field-hint';
      hint.textContent = '未启用密码：同一网络内知道地址即可访问。';
    } else if (errs.password) {
      hint.className = 'field-hint';
      hint.textContent = '访客需要输入这个密码才能访问共享。';
    } else {
      hint.className = 'field-hint is-ok';
      hint.textContent = '已启用密码（' + draft.password.trim().length + ' 个字符）：访客需要先输入密码才能访问。';
    }

    const pwSummary = $('#pwSummaryText');
    if (!enabled) pwSummary.textContent = '访问密码：未启用，同一网络内可直接访问';
    else if (errs.password) pwSummary.textContent = '访问密码：' + errs.password;
    else pwSummary.textContent = '访问密码：已启用，访客需要先输入密码';
  }

  function renderFtpAuthUi(errs) {
    const toggle = $('#ftpAuthEnabled');
    if (!toggle) return;
    const ftpOn = !!draft.protocols.ftp;
    const enabled = !!draft.ftp_user.trim();
    toggle.checked = enabled;
    toggle.disabled = tokenDead || exited || !ftpOn;

    const fields = $('#ftpAuthFields');
    if (fields) fields.hidden = !enabled;
    const user = $('#ftpUserInput');
    const pw = $('#ftpPasswordInput');
    if (document.activeElement !== user) user.value = draft.ftp_user;
    if (document.activeElement !== pw) pw.value = draft.ftp_password;
    user.disabled = !enabled || tokenDead || exited;
    pw.disabled = !enabled || tokenDead || exited;
    pw.type = ftpPwVisible ? 'text' : 'password';
    user.classList.toggle('is-invalid', !!errs.ftpUser);
    pw.classList.toggle('is-invalid', !!errs.ftpPassword);

    const eye = $('#btnToggleFtpPw');
    const gen = $('#btnGenFtpPw');
    eye.disabled = !enabled || tokenDead || exited;
    gen.disabled = !enabled || tokenDead || exited;
    setIcon(eye.querySelector('use'), ftpPwVisible ? 'i-eye-off' : 'i-eye');
    eye.title = ftpPwVisible ? '隐藏 FTP 密码' : '显示 FTP 密码';

    const ue = $('#ftpUserError');
    const pe = $('#ftpPasswordError');
    ue.hidden = !errs.ftpUser;
    ue.textContent = errs.ftpUser || '';
    pe.hidden = !errs.ftpPassword;
    pe.textContent = errs.ftpPassword || '';

    const hint = $('#ftpHint');
    hint.className = 'field-hint';
    if (!ftpOn) hint.textContent = '请先在「协议与端口」里启用 FTP 文件传输。';
    else if (!enabled) hint.textContent = '未启用：FTP 沿用访问密码账号 share；未设密码时为 anonymous / k。';
    else if (errs.ftpUser || errs.ftpPassword) hint.textContent = '请填好账号密码后再保存并启动共享。';
    else {
      hint.className = 'field-hint is-ok';
      hint.textContent = 'FTP 客户端用「' + draft.ftp_user.trim() + '」和上面的密码登录；网页 / WebDAV 也会要求账号密码。';
    }
    const note = $('#ftpAuthNote');
    if (note) note.hidden = !ftpOn;
  }

  function renderSummaryMode() {
    const el = $('#summaryModeText');
    if (!el || !draft || !status) return;
    const active = status.active;
    if (status.running && active) {
      el.textContent = '生效中：' + modeLabel(active.mode) + ' · ' + (active.bind_display || active.bind_name + '（' + active.bind_ip + '）') +
        (active.use_copyparty === false ? ' · 仅 SMB 原生共享' : '');
    } else {
      el.textContent = '保存后生效：' + modeLabel(draft.mode) + ' · ' + protoLabel(draft.protocols);
    }
  }

  function renderSettingsUi() {
    if (!status) return;
    const auto = !!status.app.autostart;
    const t = $('#autostartToggle');
    if (!autostartBusy) t.checked = auto;
    t.disabled = !!busy || tokenDead || exited;
    $('#autostartStateText').textContent = auto ? '已开启（登录 Windows 后自动启动）' : '未开启';
    const adminText = $('#adminStateText');
    if (adminText) {
      const isAdmin = !status.app || status.app.admin !== false;
      adminText.textContent = isAdmin ? '管理员（可自动配置 SMB 与防火墙）' : '普通用户（SMB 与防火墙需要管理员权限）';
    }
    const dd = $('#dataDirText');
    dd.textContent = status.app.data_dir || '—';
    dd.title = status.app.data_dir || '';
    $('#btnOpenData').disabled = tokenDead || exited;
    const fw = $('#btnFirewall');
    fw.disabled = busy === 'firewall' || tokenDead || exited;
    fw.classList.toggle('is-busy', busy === 'firewall');
    $('#btnAboutUpstream').disabled = tokenDead || exited;
    $('#btnQuitPanel').disabled = tokenDead || exited;
  }

  // ---------------------------------------------------------------- 渲染：连接与分享

  function iconBtn(iconId, title, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'icon-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = '<svg class="icon"><use href="#' + iconId + '"/></svg>';
    b.addEventListener('click', onClick);
    return b;
  }

  function iconLink(iconId, title, href) {
    const a = document.createElement('a');
    a.className = 'icon-btn';
    a.title = title;
    a.setAttribute('aria-label', title);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.innerHTML = '<svg class="icon"><use href="#' + iconId + '"/></svg>';
    return a;
  }

  function buildEndpointRow(ep) {
    const row = document.createElement('div');
    row.className = 'endpoint-item kind-' + ep.kind;

    const badge = document.createElement('span');
    badge.className = 'endpoint-badge';
    badge.textContent = ep.badge || String(ep.kind || '').toUpperCase();

    const main = document.createElement('div');
    main.className = 'endpoint-main';
    const url = document.createElement('code');
    url.className = 'endpoint-url';
    url.textContent = ep.url;
    url.title = ep.url;
    const desc = document.createElement('span');
    desc.className = 'endpoint-desc';
    desc.textContent = ep.desc || ep.label || '';
    desc.title = ep.desc || ep.label || '';
    main.appendChild(url);
    main.appendChild(desc);

    const actions = document.createElement('div');
    actions.className = 'endpoint-actions';
    actions.appendChild(iconBtn('i-copy', '复制地址', function () {
      copyText(ep.url, '已复制 ' + (ep.badge || '') + ' 地址');
    }));
    if (ep.kind === 'http' || ep.kind === 'https') {
      actions.appendChild(iconLink('i-external', '在浏览器中打开', ep.url));
    }
    if (ep.kind === 'smb' && ep.unc) {
      actions.appendChild(iconBtn('i-folder', '复制 Windows 网络路径（' + ep.unc + '）', function () {
        copyText(ep.unc, '已复制 Windows 路径 ' + ep.unc);
      }));
    }

    row.appendChild(badge);
    row.appendChild(main);
    row.appendChild(actions);
    return row;
  }

  function renderConnectUi() {
    const listEl = $('#endpointList');
    const running = !!(status && status.running);
    const eps = running ? (status.endpoints || []) : [];
    const sig = eps.map((e) => [e.id, e.badge, e.url, e.desc].join('|')).join('\n') + '|' + (status ? status.state : '');
    if (listEl.dataset.sig !== sig) {
      listEl.dataset.sig = sig;
      listEl.textContent = '';
      if (!eps.length) {
        const empty = document.createElement('div');
        empty.className = 'endpoint-empty';
        empty.textContent = status && status.state === 'error'
          ? '共享未能启动，暂时没有可用的连接地址。修正问题并重新启动后会显示在这里。'
          : '共享启动后，这里会列出每个文件夹、每种共享方式对应的连接地址。';
        listEl.appendChild(empty);
      } else {
        eps.forEach(function (ep) {
          listEl.appendChild(buildEndpointRow(ep));
        });
      }
    }
    const info = $('#shareInfo');
    const text = running && status.share_info ? status.share_info : '共享启动后，这里会生成可直接复制粘贴的分享信息（地址、协议、密码与权限）。';
    if (info.textContent !== text) info.textContent = text;
    info.classList.toggle('is-empty', !(running && status.share_info));
    $('#btnCopyInfo').disabled = !(running && status.share_info) || tokenDead;
  }

  // ---------------------------------------------------------------- 渲染：日志

  function renderLogsTag(state, pid) {
    const tag = $('#logStateTag');
    if (!tag) return;
    const map = { running: '运行中', starting: '启动中', stopped: '已停止', error: '启动失败' };
    let label = map[state] || '—';
    const st = status && status.active;
    if (state === 'running' && pid) label += ' · PID ' + pid;
    else if (state === 'running' && st && st.use_copyparty === false) label += ' · 仅 SMB 原生共享';
    tag.textContent = label;
    tag.className = 'log-state' + (state === 'running' ? ' is-live' : state === 'error' ? ' is-error' : '');
  }

  function renderLogs(data, forceScroll) {
    const view = $('#logView');
    if (!view) return;
    const lines = data && Array.isArray(data.logs) ? data.logs : [];
    const text = lines.length ? lines.join('\n') : '（暂无日志输出）';
    const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 56;
    if (view.textContent !== text) {
      const first = !logsLoaded;
      view.textContent = text;
      logsLoaded = true;
      if (first || forceScroll || nearBottom) view.scrollTop = view.scrollHeight;
    }
    renderLogsTag(data && data.state, data && data.pid);
  }

  async function refreshLogs(forceScroll) {
    if (tokenDead || exited) return;
    try {
      const data = await api('/api/logs?tail=350', { timeout: 8000 });
      renderLogs(data, !!forceScroll);
    } catch (err) {
      if (!logsLoaded) {
        const view = $('#logView');
        if (view) view.textContent = '（无法读取日志：' + (err && err.message ? err.message : '未知错误') + '）';
      }
    }
  }

  // ---------------------------------------------------------------- 渲染：总入口

  function renderAll() {
    if (!draft || !status) return;
    const errs = computeErrors();
    if (!Object.keys(errs).length) removeAlert('validation');
    updateServiceControls();
    renderOverview();
    renderQr();
    renderShareList(errs);
    renderAdapterUi(errs);
    renderProtoUi(errs);
    renderPortsUi(errs);
    renderPermsUi(errs);
    renderPasswordUi(errs);
    renderFtpAuthUi(errs);
    renderSummaryMode();
    renderSettingsUi();
    renderConnectUi();
    renderNavShares();
    renderMcpUi();
    renderMountEnv();
    renderLogsTag(status.state, status.pid);
  }

  // ---------------------------------------------------------------- 写操作

  function showValidation(errs) {
    const msgs = Object.keys(errs).map((k) => errs[k]);
    const first = msgs[0] || '请检查填写的内容';
    addAlert('warn', '请先修正以下问题', msgs.join('；'), 'validation');
    toast(first, 'warn', 3600);
    focusFirstError(errs);
  }

  async function saveDraft() {
    if (busy || !draft || tokenDead) return false;
    const errs = computeErrors();
    if (Object.keys(errs).length) {
      renderAll();
      showValidation(errs);
      return false;
    }
    removeAlert('validation');
    busy = 'save';
    epoch += 1;
    const myEpoch = epoch;
    renderAll();
    try {
      const res = await api('/api/config', { method: 'POST', body: buildPayload(), timeout: 90000 });
      removeAlert('last-error');
      applyServerStatus(res.status, { force: true, silentTransition: true });
      if (res.status.state === 'error') {
        toast('配置已保存，但共享启动失败，请查看错误提示', 'error', 4600);
      } else if (res.status.state === 'running') {
        toast('已保存并应用，共享服务已按新配置运行', 'success');
      } else {
        toast('已保存（共享当前处于停止状态）', 'success');
      }
      refreshLogs(true);
      return res.status.state !== 'error';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') {
        onTokenDead();
      } else {
        handleApiError(err, '保存失败');
      }
      return false;
    } finally {
      if (myEpoch === epoch) {
        busy = null;
        renderAll();
      }
    }
  }

  async function onShareEnabledToggle(id, checked) {
    if (!draft || tokenDead || busy) {
      renderShareList(computeErrors());
      return;
    }
    const sh = findShare(id);
    if (!sh) return;
    if (dirty) {
      sh.enabled = !!checked;
      onDraftChanged();
      toast('有未保存的修改，启用状态将在点「保存并应用」后生效', 'info', 2800);
      return;
    }
    busy = 'share:' + id;
    epoch += 1;
    const myEpoch = epoch;
    renderAll();
    try {
      const res = await api('/api/share-enabled', { method: 'POST', body: { id: id, enabled: !!checked }, timeout: 90000 });
      removeAlert('last-error');
      applyServerStatus(res.status, { force: true, silentTransition: true });
      toast('「' + folderTitle(sh.folder) + '」已' + (checked ? '启用' : '停用'), 'success', 2400);
      refreshLogs(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '切换文件夹状态失败');
    } finally {
      if (myEpoch === epoch) {
        busy = null;
        renderAll();
      }
    }
  }

  async function startService() {
    if (busy || tokenDead) return;
    if (!draft.share_enabled) {
      draft.share_enabled = true;
      dirty = computeDirty();
      const ok = await saveDraft();
      if (!ok) {
        draft.share_enabled = false;
        dirty = computeDirty();
        renderAll();
      }
      return;
    }
    busy = 'toggle';
    epoch += 1;
    const myEpoch = epoch;
    renderAll();
    try {
      const res = await api('/api/service', { method: 'POST', body: { action: 'start' }, timeout: 60000 });
      removeAlert('last-error');
      applyServerStatus(res.status, { force: true, silentTransition: true });
      if (res.status.state === 'running') toast('共享已启动', 'success');
      else if (res.status.state === 'error') toast('共享启动失败：' + (res.status.error || '未知错误'), 'error', 5000);
      refreshLogs(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '启动失败');
    } finally {
      if (myEpoch === epoch) {
        busy = null;
        renderAll();
      }
    }
  }

  async function stopService() {
    if (busy || tokenDead) return;
    if (dirty) {
      const ok = await saveDraft();
      if (!ok) return;
    }
    busy = 'toggle';
    epoch += 1;
    const myEpoch = epoch;
    renderAll();
    try {
      const res = await api('/api/service', { method: 'POST', body: { action: 'stop' }, timeout: 30000 });
      removeAlert('last-error');
      applyServerStatus(res.status, { force: true, silentTransition: true });
      toast('共享已停止', 'info');
      refreshLogs(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '停止失败');
    } finally {
      if (myEpoch === epoch) {
        busy = null;
        renderAll();
      }
    }
  }

  function onToggleService() {
    if (!status || busy || tokenDead) return;
    const st = status.state;
    if (st === 'starting') return;
    if (st === 'running') {
      if (dirty) {
        const ok = window.confirm('当前有尚未保存的修改，停止共享会放弃这些修改。\n确定要停止共享吗？');
        if (!ok) return;
        draft = normalizeCfg(status.config);
        dirty = false;
        renderAll();
      }
      stopService();
      return;
    }
    startService();
  }

  async function pickFolder(shareId) {
    if (picking || busy || tokenDead) return;
    const sh = findShare(shareId);
    if (!sh) return;
    picking = shareId;
    renderAll();
    try {
      const res = await api('/api/folder-pick', { method: 'POST', body: { initial: sh.folder || '' }, timeout: 300000 });
      removeAlert('last-error');
      if (res.path) {
        sh.folder = res.path;
        permFocusId = sh.id;
        onDraftChanged();
        toast('已选择文件夹，点击“保存并应用”生效', 'success', 2400);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '选择文件夹失败');
    } finally {
      picking = null;
      renderAll();
    }
  }

  async function loadNetwork(force) {
    try {
      const data = await api('/api/network' + (force ? '?refresh=1' : ''), { timeout: force ? 30000 : 20000 });
      net = data;
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onTokenDead();
        return false;
      }
      if (!net) net = { adapters: [], lan_detected: false, overlay_detected: false };
      if (force) throw err;
      return false;
    } finally {
      netLoaded = true;
    }
  }

  async function rescanNetwork(fromModal) {
    const btn = fromModal ? $('#btnRescanModal') : $('#btnRescanNet');
    if (btn && btn.disabled) return;
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-busy');
    }
    try {
      const ok = await loadNetwork(true);
      if (ok && net) {
        const lanList = (net.adapters || []).filter((a) => a.kind === 'lan');
        const overList = (net.adapters || []).filter((a) => a.kind === 'overlay');
        const primaryList = draft.mode === 'overlay' ? overList : lanList;
        if (draft.bind_ip && !primaryList.some((a) => a.ip === draft.bind_ip)) {
          draft.bind_ip = '';
          dirty = computeDirty();
        }
        if (draft.bind_ip_overlay && !overList.some((a) => a.ip === draft.bind_ip_overlay)) {
          draft.bind_ip_overlay = '';
          dirty = computeDirty();
        }
        const lan = lanList.length;
        const over = overList.length;
        toast('扫描完成：发现 ' + lan + ' 个局域网网卡、' + over + ' 个组网网卡', 'success', 2800);
      }
      renderAll();
      if (fromModal) closeModal();
    } catch (err) {
      handleApiError(err, '扫描网卡失败');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('is-busy');
      }
    }
  }

  function genPassword(len) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const out = [];
    const buf = new Uint32Array(len || 16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length; i++) out.push(alphabet[buf[i] % alphabet.length]);
    } else {
      for (let i = 0; i < (len || 16); i++) out.push(alphabet[Math.floor(Math.random() * alphabet.length)]);
    }
    return out.join('');
  }

  async function setAutostart(enabled) {
    if (autostartBusy || tokenDead) return;
    autostartBusy = true;
    try {
      const res = await api('/api/autostart', { method: 'POST', body: { enabled: !!enabled }, timeout: 15000 });
      if (status) status.app.autostart = !!res.autostart;
      toast(res.autostart ? '已开启开机自动启动' : '已关闭开机自动启动', 'success', 2400);
      removeAlert('last-error');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '设置开机自启失败');
    } finally {
      autostartBusy = false;
      renderAll();
    }
  }

  async function repairFirewall() {
    if (busy || tokenDead) return;
    busy = 'firewall';
    renderAll();
    try {
      const res = await api('/api/firewall/repair', { method: 'POST', body: {}, timeout: 30000 });
      if (res.ok) {
        removeAlert('last-error');
        toast(res.message || '防火墙规则已更新', 'success', 3600);
        const hint = $('#firewallHint');
        if (hint) hint.textContent = res.message || '防火墙规则已更新。';
      } else {
        const msg = res.message || '防火墙规则更新失败';
        addAlert('warn', '防火墙规则未更新', msg, 'fw');
        toast(msg, 'warn', 4200);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '修复防火墙失败');
    } finally {
      busy = null;
      renderAll();
    }
  }

  async function openTarget(target, okMessage) {
    if (tokenDead) return;
    try {
      await api('/api/open', { method: 'POST', body: { target: target }, timeout: 12000 });
      if (okMessage) toast(okMessage, 'info', 2200);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '无法打开');
    }
  }

  async function quitPanel() {
    if (tokenDead || exited) return;
    const ok = window.confirm('退出 CopyParty 面板后，托盘图标与正在运行的共享服务都会停止。\n确定要退出吗？');
    if (!ok) return;
    try {
      await api('/api/shutdown', { method: 'POST', body: {}, timeout: 10000 });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onTokenDead();
        return;
      }
    }
    exited = true;
    const layer = $('#exitLayer');
    if (layer) layer.hidden = false;
    const reloadBtn = $('#btnExitReload');
    if (reloadBtn) reloadBtn.hidden = false;
    removeAlert('last-error');
  }

  // ---------------------------------------------------------------- 配置字段事件

  function onModeClick(mode) {
    if (!draft || tokenDead) return;
    mode = MODES.indexOf(mode) !== -1 ? mode : 'lan';
    if (draft.mode === mode) return;
    draft.mode = mode;
    const lanList = net && Array.isArray(net.adapters) ? net.adapters.filter((a) => a.kind === 'lan') : [];
    const overList = net && Array.isArray(net.adapters) ? net.adapters.filter((a) => a.kind === 'overlay') : [];
    const primaryList = mode === 'overlay' ? overList : lanList;
    if (draft.bind_ip && !primaryList.some((a) => a.ip === draft.bind_ip)) draft.bind_ip = '';
    if (mode === 'both') {
      if (draft.bind_ip_overlay && !overList.some((a) => a.ip === draft.bind_ip_overlay)) draft.bind_ip_overlay = '';
    } else {
      draft.bind_ip_overlay = '';
    }
    onDraftChanged();
    if (mode === 'overlay' && netLoaded && !overList.length) openModal();
  }

  function onProtoToggle(key, checked) {
    if (!draft) return;
    const p = draft.protocols;
    p[key] = checked;
    if (key === 'webdav' && checked && !p.http && !p.https) {
      p.http = true;
      toast('WebDAV 需要网页协议支持，已同时开启 HTTP', 'info', 3000);
    }
    if ((key === 'http' || key === 'https') && !checked && !p.http && !p.https && p.webdav) {
      p.webdav = false;
      toast('已同时关闭 WebDAV：它依赖 HTTP 或 HTTPS', 'info', 3000);
    }
    if (key === 'smb' && checked) {
      toast('已开启 SMB：保存时会自动为勾选 SMB 的文件夹创建 Windows 共享，固定 TCP 445 并放行防火墙', 'info', 4000);
    }
    onDraftChanged();
  }

  function onPortInput(key, raw) {
    if (!draft) return;
    const text = String(raw).trim();
    draft.ports[key] = text === '' ? NaN : Number(text);
    onDraftChanged();
  }

  function onPermToggle(key, checked) {
    const sh = findShare(permFocusId) || draft.shares[0];
    if (!sh) return;
    const set = new Set(sh.permissions);
    if (checked) set.add(key);
    else set.delete(key);
    if ((set.has('a') || set.has('.')) && !set.has('r')) {
      set.add('r');
      if (key === 'r') toast('“管理面板”和“查看隐藏文件”需要同时具备“浏览与下载”权限，已保留该项', 'info', 3600);
    }
    sh.permissions = canonicalPerms(Array.from(set));
    onDraftChanged();
  }

  function onPresetClick(id) {
    const sh = findShare(permFocusId) || draft.shares[0];
    if (!sh) return;
    const presets = (status && status.presets) || [];
    const preset = presets.find((p) => p.id === id);
    if (!preset) return;
    sh.permissions = canonicalPerms(preset.perms);
    onDraftChanged();
  }

  function onPwEnabled(checked) {
    if (!draft) return;
    if (checked) {
      if (!draft.password) {
        draft.password = genPassword(16);
        pwVisible = true;
        toast('已生成随机密码，可自行修改', 'info', 2600);
      }
    } else {
      draft.password = '';
      pwVisible = false;
    }
    onDraftChanged();
  }

  function onGenPw() {
    if (!draft) return;
    draft.password = genPassword(16);
    pwVisible = true;
    onDraftChanged();
    toast('已生成新的随机密码', 'success', 2200);
  }

  function onFtpAuthEnabled(checked) {
    if (!draft) return;
    if (checked) {
      draft.ftp_user = draft.ftp_user.trim() || 'ftpuser';
      draft.ftp_password = genPassword(16);
      ftpPwVisible = true;
      toast('已生成 FTP 账号与随机密码，可自行修改', 'info', 2600);
    } else {
      draft.ftp_user = '';
      draft.ftp_password = '';
      ftpPwVisible = false;
    }
    onDraftChanged();
  }

  function onGenFtpPw() {
    if (!draft) return;
    draft.ftp_password = genPassword(16);
    ftpPwVisible = true;
    onDraftChanged();
    toast('已生成新的 FTP 随机密码', 'success', 2200);
  }

  // ---------------------------------------------------------------- 文件夹增删与卡片事件

  function addShare() {
    if (!draft || tokenDead || busy) return;
    if (draft.shares.length >= MAX_SHARES) return;
    const taken = new Set(draft.shares.map((s) => s.id));
    const sh = normalizeShare({
      id: newShareId(taken),
      folder: '',
      enabled: true,
      permissions: ['r'],
      web: true,
      smb: !!draft.protocols.smb,
      smb_name: '',
      smb_anonymous: false,
    });
    draft.shares.push(sh);
    permFocusId = sh.id;
    dirty = computeDirty();
    renderAll();
    if (activeSection !== 'share') setActiveSection('share', true);
    const dom = shareDom.get(sh.id);
    if (dom && dom.fields.folder) {
      try { dom.fields.folder.focus(); } catch (err) { /* ignore */ }
    }
  }

  function removeShare(id) {
    if (!draft || tokenDead || busy) return;
    const idx = draft.shares.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const sh = draft.shares[idx];
    if (!window.confirm('确认从列表中移除「' + (folderTitle(sh.folder) || '此文件夹') + '」吗？\n磁盘上的文件不会被删除，但保存后该文件夹将不再共享。')) return;
    draft.shares.splice(idx, 1);
    shareDom.delete(id);
    if (permFocusId === id) permFocusId = draft.shares.length ? draft.shares[0].id : '';
    onDraftChanged();
  }

  function onShareFieldChange(id, field, value, checked) {
    const sh = findShare(id);
    if (!sh) return;
    if (field === 'enabled') {
      onShareEnabledToggle(id, checked);
      return;
    }
    if (field === 'folder' || field === 'smb_name') {
      sh[field] = value;
    } else if (field === 'web' || field === 'smb' || field === 'smb_anonymous') {
      sh[field] = !!checked;
      if (field === 'smb' && checked && !draft.protocols.smb) {
        draft.protocols.smb = true;
        toast('已同时开启全局 SMB 协议，保存时会自动放行 TCP 445 防火墙', 'info', 3600);
      }
      if (field === 'web' && checked && !WEB_PROTOS.some((k) => draft.protocols[k])) {
        draft.protocols.http = true;
        toast('已同时开启 HTTP 协议，供网页 / WebDAV 使用', 'info', 3200);
      }
      if (field === 'smb_anonymous' && checked) {
        toast('已允许此文件夹匿名 SMB：保存并应用后生效，请仅在可信网络中使用', 'warn', 4200);
      }
      if (field === 'web' || field === 'smb') permFocusId = id;
    }
    onDraftChanged();
  }

  function bindShareListEvents() {
    const listEl = $('#shareList');
    if (!listEl) return;
    listEl.addEventListener('input', function (e) {
      const inp = e.target.closest('input[data-share-field]');
      if (!inp) return;
      const field = inp.dataset.shareField;
      if (field !== 'folder' && field !== 'smb_name') return;
      const card = inp.closest('.share-item');
      if (card) onShareFieldChange(card.dataset.shareId, field, inp.value, inp.checked);
    });
    listEl.addEventListener('change', function (e) {
      const inp = e.target.closest('input[data-share-field]');
      if (!inp) return;
      const field = inp.dataset.shareField;
      if (field === 'folder' || field === 'smb_name') return;
      const card = inp.closest('.share-item');
      if (card) onShareFieldChange(card.dataset.shareId, field, inp.value, inp.checked);
    });
    listEl.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-share-action]');
      if (!btn) return;
      const card = btn.closest('.share-item');
      if (!card) return;
      const id = card.dataset.shareId;
      const action = btn.dataset.shareAction;
      if (action === 'remove') removeShare(id);
      else if (action === 'pick') pickFolder(id);
      else if (action === 'edit-perms') {
        permFocusId = id;
        if (activeSection !== 'access') setActiveSection('access', true);
        renderAll();
        const sel = $('#permShareSelect');
        if (sel) try { sel.focus(); } catch (err) { /* ignore */ }
      }
    });
  }

  // ---------------------------------------------------------------- v3: 侧栏服务列表

  function renderNavShares() {
    const box = $('#navShares');
    if (!box || !draft) return;
    const active = new Map((status && Array.isArray(status.shares) ? status.shares : []).map((s) => [s.id, s]));
    const prot = (draft.protocols || {});
    const webOn = prot.http || prot.https || prot.webdav || prot.ftp || prot.tftp;
    const smbOn = !!prot.smb;
    box.innerHTML = '';
    if (!draft.shares.length) {
      const empty = document.createElement('p');
      empty.className = 'nav-empty';
      empty.textContent = '还没有共享连接，点下方「新建连接」创建。';
      box.appendChild(empty);
      return;
    }
    draft.shares.forEach(function (sh) {
      const st = active.get(sh.id) || {};
      const methods = [];
      if (sh.web && webOn) methods.push('网页');
      if (sh.smb && smbOn) methods.push('SMB');
      const on = sh.enabled && (st.web_active || st.smb_active);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nav-share-item' + (activeSection === 'share' && highlightShareId === sh.id ? ' is-active' : '');
      btn.dataset.shareId = sh.id;
      btn.innerHTML =
        '<span class="nav-share-dot' + (on ? ' is-on' : '') + '" aria-hidden="true"></span>' +
        '<span class="nav-share-body">' +
          '<span class="nav-share-name"></span>' +
          '<span class="nav-share-meta"></span>' +
        '</span>';
      btn.querySelector('.nav-share-name').textContent = folderTitle(sh.folder);
      btn.querySelector('.nav-share-meta').textContent =
        (sh.enabled ? '已启用' : '已停用') + (methods.length ? ' · ' + methods.join('+') : ' · 未选方式');
      btn.addEventListener('click', function () {
        highlightShareId = sh.id;
        setActiveSection('share', true);
        renderNavShares();
        const card = document.querySelector('.share-item[data-share-id="' + sh.id + '"]');
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('is-flash');
          setTimeout(function () { card.classList.remove('is-flash'); }, 1600);
        }
      });
      box.appendChild(btn);
    });
    const label = $('#navServiceLabel');
    if (label) label.textContent = '服务列表（' + draft.shares.length + '）';
  }

  // ---------------------------------------------------------------- v3: 挂载管理

  let mountsData = { mounts: [], meta: {} };
  const MOUNT_TYPE_NAMES = { webdav: 'WebDAV', ftp: 'FTP', sftp: 'SFTP', smb: 'SMB' };

  async function refreshMounts() {
    if (tokenDead || exited) return;
    try {
      mountsData = await api('/api/mounts', { timeout: 10000 });
    } catch (err) {
      mountsData = { mounts: [], meta: {} };
    }
    renderMounts();
    renderWizardMountEnv();
  }

  function renderMounts() {
    const list = $('#mountList');
    const empty = $('#mountEmptyHint');
    if (!list) return;
    const items = Array.isArray(mountsData.mounts) ? mountsData.mounts : [];
    if (empty) empty.hidden = items.length > 0;
    list.innerHTML = '';
    items.forEach(function (m) {
      const card = document.createElement('div');
      card.className = 'mount-card' + (m.mounted ? ' is-mounted' : '');
      card.innerHTML =
        '<span class="mount-icon"><svg class="icon"><use href="#i-drive"/></svg></span>' +
        '<div class="mount-body">' +
          '<div class="mount-title"><span class="mount-drive-chip"></span><b class="mount-name"></b></div>' +
          '<span class="mount-target mono"></span>' +
        '</div>' +
        '<span class="mount-state"></span>' +
        '<button type="button" class="btn btn-soft btn-sm" data-mount-action="toggle"></button>' +
        '<button type="button" class="icon-btn" data-mount-action="remove" title="删除挂载" aria-label="删除挂载"><svg class="icon"><use href="#i-trash"/></svg></button>';
      card.querySelector('.mount-drive-chip').textContent = (m.drive || '?') + ':';
      card.querySelector('.mount-name').textContent = m.name || MOUNT_TYPE_NAMES[m.type] || m.type;
      card.querySelector('.mount-target').textContent = (MOUNT_TYPE_NAMES[m.type] || m.type) + ' · ' + (m.target || '');
      const state = card.querySelector('.mount-state');
      state.textContent = m.mounted ? '已挂载' : '未挂载';
      state.classList.toggle('is-on', !!m.mounted);
      const toggle = card.querySelector('[data-mount-action="toggle"]');
      toggle.textContent = m.mounted ? '卸载' : '挂载';
      toggle.disabled = !!busyMount(m.id);
      card.querySelector('[data-mount-action="remove"]').disabled = !!busyMount(m.id);
      toggle.addEventListener('click', function () { onMountToggle(m, toggle); });
      card.querySelector('[data-mount-action="remove"]').addEventListener('click', function () { onMountRemove(m); });
      list.appendChild(card);
    });
  }

  function busyMount(id) {
    return busy === 'mount:' + id;
  }

  async function mountAction(payload, busyId) {
    if (tokenDead) return null;
    if (busyId) busy = 'mount:' + busyId;
    renderMounts();
    try {
      const res = await api('/api/mounts', { method: 'POST', body: payload, timeout: 120000 });
      mountsData = { mounts: res.mounts || [], meta: res.meta || {} };
      renderMounts();
      renderWizardMountEnv();
      if (res.message) toast(res.message, res.ok ? 'success' : 'error', 4000);
      return res;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'bad_token') onTokenDead();
      else handleApiError(err, '挂载操作失败');
      refreshMounts();
      return null;
    } finally {
      if (busyId) busy = null;
      renderMounts();
      renderMountEnv();
    }
  }

  async function onMountToggle(m, btn) {
    if (btn) btn.disabled = true;
    await mountAction({ action: 'set_enabled', id: m.id, enabled: !m.mounted }, m.id);
  }

  async function onMountRemove(m) {
    if (!window.confirm('删除挂载「' + (m.name || m.target) + '」？（已挂载的盘符会先卸载）')) return;
    const res = await mountAction({ action: 'remove', id: m.id }, m.id);
    if (res) toast('挂载已删除', 'success', 2200);
  }

  async function onInstallWinfsp(btn) {
    if (btn) btn.disabled = true;
    busy = 'winfsp';
    renderMounts();
    try {
      const res = await api('/api/mounts', { method: 'POST', body: { action: 'install_winfsp' }, timeout: 300000 });
      toast(res.message || (res.ok ? '安装完成' : '安装失败'), res.ok ? 'success' : 'error', 5000);
      if (res.meta) mountsData.meta = res.meta;
    } catch (err) {
      handleApiError(err, 'WinFsp 安装失败');
    } finally {
      busy = null;
      if (btn) btn.disabled = false;
      renderMounts();
      renderMountEnv();
      renderWizardMountEnv();
    }
  }

  function renderMountEnv() {
    const meta = mountsData.meta || {};
    const winfspText = $('#winfspStateText');
    if (winfspText) {
      winfspText.textContent = meta.winfsp
        ? '已安装，WebDAV / FTP / SFTP 可以直接挂载'
        : '未安装。WebDAV / FTP / SFTP 挂载需要它；SMB 挂载不需要。';
    }
    const rcloneText = $('#rcloneStateText');
    const rclonePill = $('#rcloneStatePill');
    if (rcloneText) rcloneText.textContent = meta.rclone ? '内置 rclone 已就绪' : '未找到内置 rclone.exe，请重新安装程序';
    if (rclonePill) rclonePill.textContent = meta.rclone ? '就绪' : '缺失';
    const free = $('#mountFreeDrive');
    if (free) free.textContent = meta.free_drive ? meta.free_drive + ':' : '无';
  }

  // ---------------------------------------------------------------- v3: MCP 页

  function renderMcpUi() {
    if (!draft) return;
    const en = $('#mcpEnabled');
    const lan = $('#mcpAllowLan');
    const ov = $('#mcpAllowOverlay');
    const mcp = draft.mcp || normalizeMcp(null);
    if (en) en.checked = !!mcp.enabled;
    if (lan) lan.checked = !!mcp.allow_lan;
    if (ov) ov.checked = !!mcp.allow_overlay;
    const info = (status && status.mcp) || {};
    const urlsBox = $('#mcpUrls');
    if (urlsBox) {
      urlsBox.innerHTML = '';
      const urls = Array.isArray(info.urls) ? info.urls : [];
      if (!info.enabled || !urls.length) {
        const p = document.createElement('p');
        p.className = 'field-hint';
        p.textContent = info.enabled ? '正在启动 MCP 端点…' : 'MCP 服务当前未启用。打开上方开关并保存后，这里会显示接入地址。';
        urlsBox.appendChild(p);
      } else {
        urls.forEach(function (u) {
          const row = document.createElement('div');
          row.className = 'mcp-url-row';
          const tag = document.createElement('span');
          tag.className = 'mcp-url-tag';
          tag.textContent = u.indexOf('127.0.0.1') !== -1 ? '本机'
            : /^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u) ? '局域网'
            : '组网';
          const code = document.createElement('code');
          code.textContent = u;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'icon-btn';
          btn.title = '复制地址';
          btn.innerHTML = '<svg class="icon"><use href="#i-copy"/></svg>';
          btn.addEventListener('click', function () { copyText(u); toast('已复制：' + u, 'success', 2200); });
          row.appendChild(tag);
          row.appendChild(code);
          row.appendChild(btn);
          urlsBox.appendChild(row);
        });
        const skipped = Array.isArray(info.skipped) ? info.skipped : [];
        if (skipped.length) {
          const p = document.createElement('p');
          p.className = 'field-hint';
          p.textContent = '以下网卡绑定失败（端口被占用）：' + skipped.join('、');
          urlsBox.appendChild(p);
        }
      }
    }
    const tokenEl = $('#mcpToken');
    if (tokenEl && TOKEN) tokenEl.textContent = TOKEN.slice(0, 8) + '…' + TOKEN.slice(-6);
    const ex = $('#mcpExample');
    if (ex) {
      const cfg = buildMcpJson(info, '<粘贴上面的访问令牌>');
      ex.textContent = cfg ? JSON.stringify(cfg, null, 2) : '（MCP 尚未启动，启用并保存后会显示配置示例）';
    }
  }

  // 生成可直接粘贴到 MCP 客户端的 mcpServers 配置 JSON
  function buildMcpJson(info, token) {
    const urls = (info && Array.isArray(info.urls)) ? info.urls : [];
    if (!urls.length) return null;
    const url = urls.find(function (u) { return u.indexOf('127.0.0.1') !== -1; }) || urls[0];
    const cfg = { mcpServers: { copyparty: { url: url } } };
    if (token) cfg.mcpServers.copyparty.headers = { Authorization: 'Bearer ' + token };
    return cfg;
  }

  // ---------------------------------------------------------------- v3: 新建配置向导

  let highlightShareId = null;

  function openWizard(id) {
    const m = document.getElementById(id);
    if (m) m.hidden = false;
  }

  function closeWizard(id) {
    const m = document.getElementById(id);
    if (m) m.hidden = true;
  }

  function shareFolderExists(folder) {
    const norm = function (v) {
      return String(v || '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
    };
    const key = norm(folder);
    if (!key) return false;
    return draft.shares.some(function (sh) { return norm(sh.folder) === key; });
  }

  async function saveNewShareWizard() {
    if (!draft || tokenDead) return;
    const folderEl = $('#wizShareFolder');
    const hint = $('#wizShareFolderHint');
    const folder = (folderEl.value || '').trim();
    if (!folder) {
      hint.textContent = '请填写要共享的文件夹路径';
      hint.classList.add('is-error');
      folderEl.focus();
      return;
    }
    if (shareFolderExists(folder)) {
      hint.textContent = '这个文件夹已经在共享列表里了';
      hint.classList.add('is-error');
      folderEl.focus();
      return;
    }
    hint.classList.remove('is-error');
    hint.textContent = '支持磁盘根目录（如 D:\\）';
    const web = $('#wizShareWeb').checked;
    const smb = $('#wizShareSmb').checked;
    const methodHint = $('#wizShareMethodHint');
    if (!web && !smb) {
      methodHint.textContent = '至少选择一种共享方式';
      methodHint.classList.add('is-error');
      return;
    }
    methodHint.classList.remove('is-error');
    methodHint.textContent = '';
    const perms = $$('#wizPermRow input').filter((i) => i.checked).map((i) => i.value);
    if (!perms.length) {
      toast('请至少选择一项权限', 'warn', 2600);
      return;
    }
    const taken = new Set(draft.shares.map((s) => s.id));
    draft.shares.push(normalizeShare({
      folder: folder,
      enabled: true,
      permissions: perms,
      web: web,
      smb: smb,
      smb_name: ($('#wizShareSmbName').value || '').trim(),
      smb_anonymous: $('#wizShareAnon').checked,
    }, taken));
    closeWizard('modalNewShare');
    // 重置向导表单
    folderEl.value = '';
    $('#wizShareSmbName').value = '';
    $('#wizShareAnon').checked = false;
    $('#wizShareWeb').checked = true;
    $('#wizShareSmb').checked = false;
    $$('#wizPermRow input').forEach(function (i) { i.checked = i.value === 'r' || i.value === 'w'; });
    highlightShareId = draft.shares[draft.shares.length - 1].id;
    const ok = await saveDraft();
    if (ok) {
      setActiveSection('share', true);
      toast('新连接已创建：' + folderTitle(folder), 'success', 3000);
      setTimeout(function () {
        const card = document.querySelector('.share-item[data-share-id="' + highlightShareId + '"]');
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }

  function renderWizardMountEnv() {
    renderMountEnv();
    const meta = mountsData.meta || {};
    const sel = $('#wizMountDrive');
    if (sel && !sel.options.length) {
      const frag = document.createDocumentFragment();
      const auto = document.createElement('option');
      auto.value = '';
      auto.textContent = '自动分配空闲盘符';
      frag.appendChild(auto);
      'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach(function (ch) {
        const o = document.createElement('option');
        o.value = ch;
        o.textContent = ch + ': 盘';
        frag.appendChild(o);
      });
      sel.innerHTML = '';
      sel.appendChild(frag);
    }
    if (sel && meta.free_drive && !sel.dataset.autoset) {
      sel.value = meta.free_drive;
      sel.dataset.autoset = '1';
    }
    const mtype = ($('#wizMountType') || {}).value || 'webdav';
    const target = $('#wizMountTarget');
    if (target) target.placeholder = mtype === 'smb'
      ? '\\\\192.168.1.5\\Media'
      : (mtype === 'webdav' ? 'http://192.168.1.5:3923/Media/' : (mtype === 'ftp' ? '192.168.1.5 或 ftp://192.168.1.5' : '192.168.1.5 或 sftp://192.168.1.5'));
    const hint = $('#wizMountTargetHint');
    if (hint) {
      hint.textContent = mtype === 'smb'
        ? '格式 \\主机\\共享名；端口固定 445'
        : (mtype === 'webdav' ? '填完整 URL（含端口与子目录），本机共享可在「连接与分享」页复制地址' : '填 主机 或 主机:端口');
    }
    const envRow = $('#wizWinfspRow');
    if (envRow) envRow.hidden = !(!meta.winfsp && mtype !== 'smb');
    const envHint = $('#wizMountEnvHint');
    if (envHint) {
      envHint.textContent = mtype === 'smb'
        ? 'SMB 挂载使用 Windows 原生能力，账号留空时使用当前 Windows 登录身份。'
        : (meta.winfsp ? 'WinFsp 已安装，可以直接挂载。' : '该协议需要 WinFsp 驱动（下方可一键安装）。');
    }
  }

  async function saveNewMountWizard() {
    if (tokenDead) return;
    const targetEl = $('#wizMountTarget');
    const payload = {
      action: 'create',
      type: ($('#wizMountType').value || 'webdav'),
      target: (targetEl.value || '').trim(),
      user: ($('#wizMountUser').value || '').trim(),
      password: $('#wizMountPassword').value || '',
      drive: ($('#wizMountDrive').value || ''),
      name: ($('#wizMountName').value || '').trim(),
      enabled: true,
    };
    if (!payload.target) {
      toast('请填写挂载地址', 'warn', 2600);
      targetEl.focus();
      return;
    }
    const saveBtn = $('#btnWizMountSave');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await mountAction(payload, null);
      if (!res) return; // 失败时保持向导打开，方便修改地址或账号后重试
      closeWizard('modalNewMount');
      const mounts = Array.isArray(res.mounts) ? res.mounts : [];
      const created = mounts.find(function (m) { return m.id === res.id; }) || mounts[mounts.length - 1];
      setActiveSection('mounts', true);
      toast(created && created.mounted
        ? '挂载成功：盘符 ' + (created.drive || '?') + ': 已就绪，打开资源管理器即可使用'
        : '挂载配置已保存（当前未挂载）', 'success', 4200);
      targetEl.value = '';
      $('#wizMountUser').value = '';
      $('#wizMountPassword').value = '';
      $('#wizMountName').value = '';
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- 导航与弹窗

  function setActiveSection(id, force) {
    const sec = document.getElementById(id);
    if (!sec || !sec.classList.contains('panel-section')) return;
    const changed = activeSection !== id;
    activeSection = id;
    $$('.panel-section').forEach(function (s) {
      s.classList.toggle('is-active', s.id === id);
    });
    $$('.nav-item').forEach(function (a) {
      const on = a.dataset.nav === id;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    const pt = $('#pageTitle');
    const ps = $('#pageSubtitle');
    const t = sec.dataset.title || '';
    const s = sec.dataset.subtitle || '';
    if (pt && pt.textContent !== t) pt.textContent = t;
    if (ps && ps.textContent !== s) {
      ps.textContent = s;
      ps.title = s;
    }
    document.title = t ? t + ' · CopyParty 面板' : 'CopyParty 面板';
    if (changed || force) {
      try { window.scrollTo(0, 0); } catch (err) { /* ignore */ }
    }
    if (id === 'logs' && (force || changed || document.visibilityState !== 'hidden')) refreshLogs(false);
    if (id === 'mounts' && (changed || force)) refreshMounts();
    if (id === 'mcp' && (changed || force)) renderMcpUi();
    if (draft) renderNavShares();
  }

  function onNavClick(e, id) {
    const sec = document.getElementById(id);
    if (!sec) return;
    e.preventDefault();
    setActiveSection(id, true);
    if (history.replaceState) history.replaceState(null, '', '#' + id);
    else location.hash = id;
  }

  function openModal() {
    const m = $('#modal');
    if (m) m.hidden = false;
  }

  function closeModal() {
    const m = $('#modal');
    if (m) m.hidden = true;
  }

  // ---------------------------------------------------------------- 事件绑定

  function bindEvents() {
    // 导航
    $$('.nav-item').forEach(function (a) {
      a.addEventListener('click', function (e) {
        onNavClick(e, a.dataset.nav);
      });
    });
    const brand = $('.brand');
    if (brand) {
      brand.addEventListener('click', function (e) {
        onNavClick(e, 'overview');
      });
    }
    window.addEventListener('hashchange', function () {
      const h = (location.hash || '').replace('#', '');
      if (h && document.getElementById(h) && h !== activeSection) setActiveSection(h, true);
    });

    // 顶栏
    $('#btnSave').addEventListener('click', function () { saveDraft(); });
    $('#btnToggleService').addEventListener('click', onToggleService);

    // 总览 / 二维码
    $('#btnCopyUrl').addEventListener('click', function () {
      const ep = status && status.endpoints && status.endpoints[0];
      if (ep) copyText(ep.url, '已复制访问地址');
    });
    $('#btnOpenShare').addEventListener('click', function () { openTarget('share'); });
    $('#btnCopyInfoHero').addEventListener('click', function () {
      if (status && status.share_info) copyText(status.share_info, '已复制完整分享信息');
    });
    $('#qrSelect').addEventListener('change', function (e) {
      qrSelection = e.target.value;
      renderQr();
    });
    $('#btnCopyQr').addEventListener('click', function () {
      const list = (status && status.qr_endpoints) || [];
      const cur = list.find((e) => e.id === qrSelection);
      if (cur) copyText(cur.url, '已复制二维码对应的地址');
    });

    // 共享内容
    bindShareListEvents();
    const addTop = $('#btnAddShare');
    const addBottom = $('#btnAddShareBottom');
    if (addTop) addTop.addEventListener('click', addShare);
    if (addBottom) addBottom.addEventListener('click', addShare);

    // 新建配置向导
    const navNewShare = $('#btnNavNewShare');
    if (navNewShare) navNewShare.addEventListener('click', function () {
      const hint = $('#wizShareFolderHint');
      if (hint) { hint.classList.remove('is-error'); hint.textContent = '支持磁盘根目录（如 D:\\）'; }
      const mh = $('#wizShareMethodHint');
      if (mh) { mh.classList.remove('is-error'); mh.textContent = ''; }
      openWizard('modalNewShare');
    });
    const navNewMount = $('#btnNavNewMount');
    if (navNewMount) navNewMount.addEventListener('click', function () { renderWizardMountEnv(); openWizard('modalNewMount'); });
    const mountTop = $('#btnNewMountTop');
    if (mountTop) mountTop.addEventListener('click', function () { renderWizardMountEnv(); openWizard('modalNewMount'); });
    $$('[data-close-wizard]').forEach(function (el) {
      el.addEventListener('click', function () { closeWizard(el.dataset.closeWizard); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      closeWizard('modalNewShare');
      closeWizard('modalNewMount');
    });
    $('#btnWizSharePick').addEventListener('click', async function () {
      try {
        const res = await api('/api/folder-pick', { method: 'POST', body: { initial: ($('#wizShareFolder').value || '') }, timeout: 120000 });
        if (res && res.path) $('#wizShareFolder').value = res.path;
      } catch (err) {
        handleApiError(err, '选择文件夹失败');
      }
    });
    $('#btnWizShareSave').addEventListener('click', saveNewShareWizard);
    $('#wizMountType').addEventListener('change', renderWizardMountEnv);
    $('#btnWizMountSave').addEventListener('click', saveNewMountWizard);
    const btnWizWinfsp = $('#btnWizInstallWinfsp');
    if (btnWizWinfsp) btnWizWinfsp.addEventListener('click', function () { onInstallWinfsp(btnWizWinfsp); });

    // 挂载管理
    const btnInstall = $('#btnInstallWinfsp');
    if (btnInstall) btnInstall.addEventListener('click', function () { onInstallWinfsp(btnInstall); });

    // MCP 页
    const mcpEnabled = $('#mcpEnabled');
    const mcpLan = $('#mcpAllowLan');
    const mcpOverlay = $('#mcpAllowOverlay');
    if (mcpEnabled) mcpEnabled.addEventListener('change', function (e) { if (draft) { draft.mcp.enabled = e.target.checked; onDraftChanged(); } });
    if (mcpLan) mcpLan.addEventListener('change', function (e) { if (draft) { draft.mcp.allow_lan = e.target.checked; onDraftChanged(); } });
    if (mcpOverlay) mcpOverlay.addEventListener('change', function (e) { if (draft) { draft.mcp.allow_overlay = e.target.checked; onDraftChanged(); } });
    $('#btnCopyMcpToken').addEventListener('click', function () { copyText(TOKEN, '已复制 MCP 访问令牌'); });
    $('#btnCopyMcpJson').addEventListener('click', function () {
      const info = (status && status.mcp) || {};
      const cfg = buildMcpJson(info, TOKEN);
      if (!cfg) {
        toast('MCP 尚未启动：请先启用 MCP 并点击「保存并应用」', 'error', 3200);
        return;
      }
      copyText(JSON.stringify(cfg, null, 2), '已复制 MCP JSON（含访问令牌，可直接粘贴到客户端配置）');
    });
    $('#btnMcpRestart').addEventListener('click', async function () {
      const btn = $('#btnMcpRestart');
      if (btn) btn.disabled = true;
      try {
        const res = await api('/api/mcp-restart', { method: 'POST', body: {}, timeout: 30000 });
        if (res && res.mcp) {
          if (status) status.mcp = res.mcp;
          renderMcpUi();
          toast('MCP 已按当前网卡重新绑定', 'success', 2600);
        }
      } catch (err) {
        handleApiError(err, '重启 MCP 失败');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    // 模态（组网指引）已在下方 data-close-modal 统一绑定
    $$('.mode-card').forEach(function (card) {
      card.addEventListener('click', function () { onModeClick(card.dataset.mode); });
    });
    $('#adapterSelect').addEventListener('change', function (e) {
      if (!draft) return;
      draft.bind_ip = e.target.value || '';
      onDraftChanged();
    });
    const selOverlay = $('#adapterSelectOverlay');
    if (selOverlay) {
      selOverlay.addEventListener('change', function (e) {
        if (!draft) return;
        draft.bind_ip_overlay = e.target.value || '';
        onDraftChanged();
      });
    }
    $('#btnRescanNet').addEventListener('click', function () { rescanNetwork(false); });
    $('#btnOverlayGuide').addEventListener('click', openModal);
    $('#btnOpenTailscale').addEventListener('click', function () { openTarget('tailscale'); });

    // 协议与端口
    $$('input[data-proto-toggle]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        onProtoToggle(inp.dataset.protoToggle, inp.checked);
      });
    });
    $('#portWeb').addEventListener('input', function (e) { onPortInput('web', e.target.value); });
    $('#portFtp').addEventListener('input', function (e) { onPortInput('ftp', e.target.value); });
    $('#portTftp').addEventListener('input', function (e) { onPortInput('tftp', e.target.value); });

    // 权限与密码
    const permShareSelect = $('#permShareSelect');
    if (permShareSelect) {
      permShareSelect.addEventListener('change', function (e) {
        permFocusId = e.target.value;
        renderAll();
      });
    }
    $$('#presetGrid .preset-card').forEach(function (card) {
      card.addEventListener('click', function () { onPresetClick(card.dataset.preset); });
    });
    $$('#permList input[data-perm]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        onPermToggle(inp.dataset.perm, inp.checked);
      });
    });
    $('#pwEnabled').addEventListener('change', function (e) { onPwEnabled(e.target.checked); });
    $('#passwordInput').addEventListener('input', function (e) {
      if (!draft) return;
      draft.password = e.target.value;
      onDraftChanged();
    });
    $('#btnTogglePw').addEventListener('click', function () {
      pwVisible = !pwVisible;
      const input = $('#passwordInput');
      input.type = pwVisible ? 'text' : 'password';
      setIcon($('#btnTogglePw').querySelector('use'), pwVisible ? 'i-eye-off' : 'i-eye');
    });
    $('#btnGenPw').addEventListener('click', onGenPw);

    // FTP 独立账号
    $('#ftpAuthEnabled').addEventListener('change', function (e) { onFtpAuthEnabled(e.target.checked); });
    $('#ftpUserInput').addEventListener('input', function (e) {
      if (!draft) return;
      draft.ftp_user = e.target.value;
      onDraftChanged();
    });
    $('#ftpPasswordInput').addEventListener('input', function (e) {
      if (!draft) return;
      draft.ftp_password = e.target.value;
      onDraftChanged();
    });
    $('#btnToggleFtpPw').addEventListener('click', function () {
      ftpPwVisible = !ftpPwVisible;
      $('#ftpPasswordInput').type = ftpPwVisible ? 'text' : 'password';
      setIcon($('#btnToggleFtpPw').querySelector('use'), ftpPwVisible ? 'i-eye-off' : 'i-eye');
    });
    $('#btnGenFtpPw').addEventListener('click', onGenFtpPw);

    // 连接与分享
    $('#btnCopyInfo').addEventListener('click', function () {
      if (status && status.share_info) copyText(status.share_info, '已复制完整分享信息');
    });

    // 日志
    $('#btnRefreshLogs').addEventListener('click', function () { refreshLogs(true); });
    $('#btnCopyLogs').addEventListener('click', function () {
      const view = $('#logView');
      const text = view ? view.textContent : '';
      if (text && text.indexOf('（') !== 0) copyText(text, '已复制日志内容');
      else toast('暂无可复制的日志', 'info');
    });

    // 设置
    $('#autostartToggle').addEventListener('change', function (e) {
      setAutostart(e.target.checked);
    });
    $('#btnFirewall').addEventListener('click', repairFirewall);
    $('#btnOpenData').addEventListener('click', function () { openTarget('data'); });
    $('#btnAboutUpstream').addEventListener('click', function () { openTarget('upstream'); });
    $('#btnQuitPanel').addEventListener('click', quitPanel);
    const exitReload = $('#btnExitReload');
    if (exitReload) exitReload.addEventListener('click', function () { location.reload(); });
    const sideUpstream = $('#btnOpenUpstream');
    if (sideUpstream) sideUpstream.addEventListener('click', function () { openTarget('upstream'); });

    // 弹窗
    $$('[data-close-modal]').forEach(function (el) {
      el.addEventListener('click', closeModal);
    });
    $$('.tool-link[data-open]').forEach(function (el) {
      el.addEventListener('click', function () { openTarget(el.dataset.open); });
    });
    $('#btnRescanModal').addEventListener('click', function () { rescanNetwork(true); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeModal();
    });

    // 离开页面时若有未保存修改给出提示
    window.addEventListener('beforeunload', function (e) {
      if (dirty && !tokenDead && !exited) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    // 回到前台立即刷新
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && !tokenDead && !exited && !busy) {
        tick();
        if (activeSection === 'logs') refreshLogs(false);
      }
    });
  }

  // ---------------------------------------------------------------- 轮询

  async function tick() {
    if (document.hidden || tokenDead || exited || polling || busy) return;
    polling = true;
    const myEpoch = epoch;
    try {
      const st = await api('/api/status', { timeout: 7000 });
      if (myEpoch !== epoch || busy || tokenDead || exited) return;
      onPanelConnected();
      applyServerStatus(st);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onTokenDead();
      else if (!document.hidden) onPanelDisconnected();
    } finally {
      polling = false;
    }
  }

  async function logsTick() {
    if (document.hidden || tokenDead || exited || logsPolling || activeSection !== 'logs') return;
    logsPolling = true;
    try {
      await refreshLogs(false);
    } finally {
      logsPolling = false;
    }
  }

  // ---------------------------------------------------------------- 初始化

  async function init() {
    bindEvents();

    // 初始分区
    const hash = (location.hash || '').replace('#', '');
    setActiveSection(hash && document.getElementById(hash) ? hash : 'overview', true);

    // 并行加载状态与网卡
    const statusPromise = (async function () {
      try {
        const st = await api('/api/status', { timeout: 8000 });
        onPanelConnected();
        applyServerStatus(st, { force: true });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onTokenDead();
        else onPanelDisconnected();
      }
    })();
    const netPromise = loadNetwork(false);
    const mountPromise = refreshMounts();
    await Promise.allSettled([statusPromise, netPromise, mountPromise]);
    renderAll();
    refreshLogs(false);

    setInterval(tick, 2500);
    setInterval(logsTick, 2000);
  }

  // 暴露给调试与内联检查（只读）
  window.__cpPanel = {
    get state() { return status; },
    get draft() { return draft; },
    get dirty() { return dirty; },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
