/* ==========================================================================
   CopyParty 面板 · 在线静态版（纯浏览器内存模式）
   本脚本不发起任何网络请求，不访问本地磁盘，
   不使用任何浏览器持久化存储；全部状态仅保存在以下内存变量中，刷新即清空。
   ========================================================================== */
(function () {
  'use strict';

  const PERM_ORDER = ['r', 'w', 'm', 'd', 'a', '.'];
  const WEB_PROTOS = ['http', 'https', 'webdav', 'ftp', 'tftp'];
  const PROTO_NAMES = { http: 'HTTP', https: 'HTTPS', webdav: 'WebDAV', ftp: 'FTP', tftp: 'TFTP', smb: 'SMB' };
  const SMB_PORT = 445;
  const MAX_SHARES = 32;
  const SMB_NAME_BAD = /[\\/:*?"<>|\x00-\x1f]/;
  const PASSIVE_START = 12000;
  const PASSIVE_END = 12099;
  const MODES = ['lan', 'overlay', 'both'];
  const MODE_NAMES = { lan: '局域网共享', overlay: '组网共享', both: '局域网 + 组网' };
  const REPO_URL = 'https://github.com/bubu-LZY/CopyPartyPanel';

  const PRESETS = [
    { id: 'read', perms: ['r'] },
    { id: 'upload', perms: ['w'] },
    { id: 'readwrite', perms: ['r', 'w'] },
    { id: 'modify', perms: ['r', 'w', 'm', 'd'] },
    { id: 'full', perms: ['r', 'w', 'm', 'd', 'a', '.'] },
  ];

  const DEMO_NET = {
    adapters: [
      { ip: '192.168.1.24', name: 'Wi-Fi（示例）', kind: 'lan', tag: '局域网', recommended: true, desc: '示例局域网地址' },
      { ip: '198.51.100.34', name: '组网虚拟网卡（示例）', kind: 'overlay', tag: 'P2P 直连', recommended: true, desc: '示例组网地址，优先 P2P 直连' },
    ],
    lan_detected: true,
    overlay_detected: true,
  };

  const SAMPLE_FOLDERS = [
    'D:\\',
    'D:\\资料\\共享',
    'D:\\照片',
    'E:\\项目文件',
    'D:\\下载\\待分发',
  ];

  // ---------------------------------------------------------------- 内存状态

  let status = null;
  let draft = null;
  let dirty = false;
  let busy = null;
  let permFocusId = '';
  let activeSection = 'overview';
  let qrSelection = '';
  let qrRendered = '';
  let pwVisible = false;
  let ftpPwVisible = false;
  let uptimeStart = 0;
  const logs = [];
  const shareDom = new Map();
  const alerts = new Map();

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  // ---------------------------------------------------------------- 工具

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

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
    if (/^[A-Za-z]:[\\/]?$/.test(s)) return s[0].toUpperCase();
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function folderTitle(path) {
    const s = String(path || '').trim();
    if (/^[A-Za-z]:[\\/]?$/.test(s)) return s[0].toUpperCase() + ' 盘根目录';
    return baseName(s) || '未命名文件夹';
  }

  function mountName(sh, idx) {
    const b = baseName(sh.folder);
    const clean = (b || ('dir' + (idx + 1))).replace(/[^A-Za-z0-9_\-\u4e00-\u9fff]/g, '_');
    return clean || ('dir' + (idx + 1));
  }

  function autoSmbName(sh, taken) {
    const b = baseName(sh.folder);
    const base = /^[A-Za-z]$/.test(b) ? 'CopyParty-' + b.toUpperCase() : 'CopyParty-' + (b || 'Share').replace(/[\\/:*?"<>|\s]+/g, '_');
    let name = base;
    let n = 2;
    while (taken.has(name.toLowerCase())) {
      name = base + '-' + n;
      n += 1;
    }
    taken.add(name.toLowerCase());
    return name;
  }

  function modeLabel(mode) {
    return MODE_NAMES[mode] || MODE_NAMES.lan;
  }

  function modeUsesOverlay(mode) {
    return mode === 'overlay' || mode === 'both';
  }

  function portNum(v) {
    if (v === '' || v === null || v === undefined) return NaN;
    const n = Number(v);
    return Number.isInteger(n) ? n : NaN;
  }

  function setValue(el, value) {
    if (!el || document.activeElement === el) return;
    if (el.value !== value) el.value = value;
  }

  function setIcon(useEl, iconId) {
    if (useEl) useEl.setAttribute('href', '#' + iconId);
  }

  function nowTime() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function logLine(text) {
    logs.push('[' + nowTime() + '] ' + text);
    while (logs.length > 300) logs.shift();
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
    return {
      shares: (Array.isArray(c.shares) ? c.shares : []).map((s) => normalizeShare(s, taken)),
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
        id: s.id, folder: s.folder, enabled: s.enabled, permissions: s.permissions,
        web: s.web, smb: s.smb, smb_name: s.smb_name, smb_anonymous: s.smb_anonymous,
      })),
      mode: n.mode, bind_ip: n.bind_ip, bind_ip_overlay: n.bind_ip_overlay,
      protocols: [n.protocols.http, n.protocols.https, n.protocols.webdav, n.protocols.ftp, n.protocols.tftp, n.protocols.smb],
      ports: [port(n.ports.web), port(n.ports.ftp), port(n.ports.tftp)],
      password: n.password.trim(),
      ftp_user: n.ftp_user.trim(), ftp_password: n.ftp_password.trim(),
      mcp: [n.mcp.enabled, n.mcp.allow_lan, n.mcp.allow_overlay],
      share_enabled: n.share_enabled,
    };
  }

  function defaultConfig() {
    return normalizeCfg({
      shares: [
        { id: 'sdemo01', folder: 'D:\\', enabled: true, permissions: ['r'], web: true, smb: false, smb_name: '', smb_anonymous: false },
        { id: 'sdemo02', folder: 'D:\\资料\\共享', enabled: true, permissions: ['r', 'w', 'm', 'd'], web: true, smb: true, smb_name: 'CopyParty-共享', smb_anonymous: false },
      ],
      mode: 'lan',
      protocols: { http: true, https: true, webdav: true, ftp: false, tftp: false, smb: true },
      ports: { web: 3923, ftp: 3921, tftp: 3969 },
      password: '',
      share_enabled: true,
    });
  }

  // ---------------------------------------------------------------- 模拟状态生成

  function selectedBinds(cfg) {
    const lan = DEMO_NET.adapters.filter((a) => a.kind === 'lan');
    const over = DEMO_NET.adapters.filter((a) => a.kind === 'overlay');
    const pick = (list, ip) => list.find((a) => a.ip === ip) || list.find((a) => a.recommended) || list[0] || null;
    if (cfg.mode === 'both') {
      const out = [];
      const l = pick(lan, cfg.bind_ip);
      const o = pick(over, cfg.bind_ip_overlay);
      if (l) out.push({ kind: 'lan', adapter: l });
      if (o) out.push({ kind: 'overlay', adapter: o });
      return out;
    }
    const list = cfg.mode === 'overlay' ? over : lan;
    const a = pick(list, cfg.bind_ip);
    return a ? [{ kind: cfg.mode, adapter: a }] : [];
  }

  function buildStatus(cfg, running) {
    const c = normalizeCfg(cfg);
    const binds = selectedBinds(c);
    const p = c.protocols;
    const smbTaken = new Set();
    const smbNames = new Map();
    c.shares.forEach(function (sh) {
      if (sh.smb_name) smbTaken.add(sh.smb_name.trim().toLowerCase());
    });
    c.shares.forEach(function (sh) {
      if (sh.smb) smbNames.set(sh.id, sh.smb_name.trim() || autoSmbName(sh, smbTaken));
    });

    const shareStates = c.shares.map(function (sh) {
      return {
        id: sh.id,
        folder_exists: true,
        web_active: !!(running && p.smb !== undefined && WEB_PROTOS.some((k) => p[k]) && sh.enabled && sh.web),
        smb_active: !!(running && p.smb && sh.enabled && sh.smb),
        smb_name: smbNames.get(sh.id) || '',
      };
    });

    const endpoints = [];
    let seq = 0;
    function pushEp(badge, kind, url, desc, shareId, unc) {
      endpoints.push({
        id: 'ep' + (++seq),
        badge: badge, kind: kind, url: url, desc: desc,
        share_id: shareId || '', unc: unc || '',
        scope: badge.indexOf('组网') !== -1 ? '组网' : '局域网',
      });
    }

    if (running) {
      binds.forEach(function (b) {
        const ip = b.adapter.ip;
        const scope = b.kind === 'overlay' ? '组网' : '局域网';
        c.shares.forEach(function (sh, idx) {
          if (!sh.enabled) return;
          const title = folderTitle(sh.folder);
          const mnt = mountName(sh, idx);
          const smbName = smbNames.get(sh.id) || '';
          if (sh.web) {
            if (p.http) pushEp(scope + ' · HTTP', 'http', 'http://' + ip + ':' + c.ports.web + '/' + mnt + '/', title + ' · 网页浏览（示例）', sh.id);
            if (p.https) pushEp(scope + ' · HTTPS', 'https', 'https://' + ip + ':' + c.ports.web + '/' + mnt + '/', title + ' · 加密网页（示例）', sh.id);
            if (p.webdav) pushEp(scope + ' · WebDAV', 'webdav', (p.https ? 'https://' : 'http://') + ip + ':' + c.ports.web + '/' + mnt + '/', title + ' · 映射网络磁盘（示例）', sh.id);
            if (p.ftp) pushEp(scope + ' · FTP', 'ftp', 'ftp://' + ip + ':' + c.ports.ftp + '/' + mnt + '/', title + ' · FTP 传输（示例）', sh.id);
            if (p.tftp) pushEp(scope + ' · TFTP', 'tftp', 'tftp://' + ip + ':' + c.ports.tftp + '/' + mnt + '/', title + ' · TFTP 传输（示例）', sh.id);
          }
          if (sh.smb && p.smb && smbName) {
            pushEp(scope + ' · SMB', 'smb', 'smb://' + ip + '/' + smbName, title + ' · ' + (sh.smb_anonymous ? '匿名/账户' : 'Windows 账户') + '（示例）', sh.id, '\\\\' + ip + '\\' + smbName);
          }
        });
      });
    }
    const capped = endpoints.slice(0, 40);
    const qrEndpoints = capped
      .filter((e) => e.kind !== 'tftp')
      .map((e) => ({ id: e.id, label: e.badge + ' · ' + e.desc, url: e.url }));

    const primary = binds[0] ? binds[0].adapter : null;
    const active = primary ? {
      mode: c.mode,
      bind_ip: primary.ip,
      bind_name: primary.name,
      bind_display: primary.name + '（' + primary.ip + '）',
      use_copyparty: WEB_PROTOS.some((k) => p[k]) && c.shares.some((s) => s.enabled && s.web),
    } : null;

    const enabledShares = c.shares.filter((s) => s.enabled);
    let shareInfo = '';
    if (running && capped.length) {
      const lines = [
        'CopyParty 面板 · 示例分享信息（在线静态版模拟，非真实连接地址）',
        '共享范围：' + modeLabel(c.mode),
        '启用协议：' + protoLabel(p),
        '访问密码：' + (c.password ? '已启用（示例）' : '未启用（示例）'),
        'FTP 登录：' + (c.ftp_user && c.ftp_password && p.ftp
          ? '账号 ' + c.ftp_user + ' / 密码 ' + c.ftp_password + '（示例，仅内存）'
          : (c.password ? '账号 share / 访问密码（示例）' : 'anonymous / k（示例）')),
        '共享文件夹：' + enabledShares.length + ' 个',
        '',
      ];
      capped.forEach(function (e) {
        lines.push('[' + e.badge + '] ' + e.url + '  —  ' + e.desc);
      });
      lines.push('');
      lines.push('说明：在线静态版不启动任何服务，以上地址仅供界面预览。');
      shareInfo = lines.join('\n');
    }

    return {
      state: running ? 'running' : 'stopped',
      running: running,
      config: c,
      active: active,
      endpoints: capped,
      qr_endpoints: qrEndpoints,
      shares: shareStates,
      share_info: shareInfo,
      presets: PRESETS,
      uptime_sec: running ? Math.max(0, Math.floor((Date.now() - uptimeStart) / 1000)) : 0,
      pid: null,
      app: { admin: true, autostart: false, data_dir: '仅浏览器内存' },
      error: '',
    };
  }

  function computeDirty() {
    if (!draft || !status || !status.config) return false;
    return JSON.stringify(cfgForCompare(draft)) !== JSON.stringify(cfgForCompare(status.config));
  }

  function onDraftChanged() {
    dirty = computeDirty();
    renderAll();
  }

  // ---------------------------------------------------------------- 校验

  function computeErrors() {
    const errs = {};
    if (!draft) return errs;

    if (!draft.shares.length) errs.shares_empty = '请至少添加一个要共享的文件夹';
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
      if (!sh.web && !sh.smb) errs[key + 'method'] = '至少勾选一种共享方式：网页/WebDAV/FTP 或 SMB';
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
      if (!Number.isInteger(v) || v < 1024 || v > 65535) errs[def[2]] = def[1] + '必须是 1024–65535 之间的整数';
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
        if (seen.has(v)) errs.portGeneral = item[1] + '与' + seen.get(v) + '的端口号不能相同（' + v + '）';
        else seen.set(v, item[1]);
      });
      if (!errs.portGeneral && (p.ftp || p.tftp)) {
        active.forEach(function (item) {
          const v = draft.ports[item[0]];
          if (!errs.portGeneral && Number.isFinite(v) && v >= PASSIVE_START && v <= PASSIVE_END) {
            errs.portGeneral = item[1] + '端口 ' + v + ' 与 FTP/TFTP 被动端口范围 ' + PASSIVE_START + '–' + PASSIVE_END + ' 冲突';
          }
        });
      }
      if (!errs.portGeneral && p.smb) {
        active.forEach(function (item) {
          if (draft.ports[item[0]] === SMB_PORT) errs.portGeneral = 'SMB 固定使用 TCP ' + SMB_PORT + ' 端口，' + item[1] + '端口不能也设为 ' + SMB_PORT;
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
      const t2 = fp.trim();
      if (!t2) errs.ftpPassword = '启用 FTP 独立账号时，请填写 FTP 密码（或点击「随机生成」）';
      else if (/[\u0000-\u001f\u007f]/.test(fp)) errs.ftpPassword = 'FTP 密码不能包含换行或控制字符';
      else if (t2.length < 4) errs.ftpPassword = 'FTP 密码至少需要 4 个字符';
      else if (t2.length > 128) errs.ftpPassword = 'FTP 密码不能超过 128 个字符';
    }
    return errs;
  }

  function focusFirstError(errs) {
    const order = [
      ['shares_empty', '#btnAddShare', 'share'],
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
        if (order[i][2] !== activeSection) setActiveSection(order[i][2], true);
        const el = $(order[i][1]);
        if (el && !el.disabled) { try { el.focus(); } catch (e) { /* ignore */ } return; }
      }
    }
    const keys = Object.keys(errs);
    for (let i = 0; i < keys.length; i++) {
      const m = /^share:(\d+):(.+)$/.exec(keys[i]);
      if (!m) continue;
      const sh = draft.shares[Number(m[1])];
      if (!sh) continue;
      const dom = shareDom.get(sh.id);
      if (!dom) continue;
      const field = m[2];
      if (field === 'perms') {
        permFocusId = sh.id;
        setActiveSection('access', true);
        renderAll();
        const sel = $('#permShareSelect');
        if (sel) try { sel.focus(); } catch (e) { /* ignore */ }
        return;
      }
      if (activeSection !== 'share') setActiveSection('share', true);
      if (dom.root.scrollIntoView) {
        try { dom.root.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* ignore */ }
      }
      const target = dom.fields[field] || dom.root;
      if (target && target.focus) try { target.focus(); } catch (e) { /* ignore */ }
      return;
    }
  }

  // ---------------------------------------------------------------- 提示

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
      el.querySelector('.alert-close').addEventListener('click', function () { removeAlert(id); });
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
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 240);
    }, ms || 3200);
  }

  // ---------------------------------------------------------------- 复制

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    let ok = false;
    try { ta.select(); ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    if (!ok) throw new Error('copy failed');
  }

  async function copyText(text, okMessage) {
    if (!text) return;
    let done = false;
    try {
      if (navigator.clipboard && window.isSecureContext !== false) {
        await navigator.clipboard.writeText(text);
        done = true;
      } else {
        fallbackCopy(text);
        done = true;
      }
    } catch (err) {
      try { fallbackCopy(text); done = true; } catch (err2) { done = false; }
    }
    if (done) toast(okMessage || '已复制到剪贴板', 'success', 2200);
    else toast('浏览器拒绝了剪贴板权限，请手动选中文本复制', 'error');
  }

  // ---------------------------------------------------------------- 渲染：顶栏

  function updateServiceControls() {
    if (!status) return;
    const st = status.state;
    const pill = $('#statusPill');
    const text = $('#statusText');
    const map = {
      stopped: ['is-stopped', '模拟未启动'],
      running: ['is-running', '模拟运行中'],
      error: ['is-error', '模拟失败'],
    };
    const info = map[st] || ['is-stopped', st || '未知'];
    if (pill) pill.className = 'status-pill ' + info[0];
    if (text) text.textContent = info[1];

    const toggle = $('#btnToggleService');
    const toggleLabel = $('#toggleLabel');
    if (toggle && toggleLabel) {
      const on = st === 'running';
      toggleLabel.textContent = on ? '停止模拟共享' : '启动模拟共享';
      setIcon(toggle.querySelector('use'), on ? 'i-stop' : 'i-play');
      toggle.disabled = !!busy;
      toggle.classList.toggle('is-busy', busy === 'toggle');
      toggle.title = on ? '停止模拟共享' : '按当前内存配置启动模拟共享';
    }

    const save = $('#btnSave');
    const saveLabel = $('#saveLabel');
    if (save && saveLabel) {
      saveLabel.textContent = busy === 'save' ? '正在应用…' : '应用到模拟运行';
      save.disabled = !!busy;
      save.classList.toggle('is-busy', busy === 'save');
      save.classList.toggle('is-dirty', dirty && busy !== 'save');
      save.title = dirty ? '有未应用的修改，点击应用到模拟运行' : '按当前内存配置重新生成示例地址';
    }
    const badge = $('#dirtyBadge');
    if (badge) badge.hidden = !dirty;
  }

  // ---------------------------------------------------------------- 渲染：总览

  function expectedUrl(cfg) {
    const p = cfg.protocols;
    const port = cfg.ports.web;
    const ip = '192.168.1.24';
    if (p.http) return 'http://' + ip + ':' + port + '/';
    if (p.https) return 'https://' + ip + ':' + port + '/';
    if (p.ftp) return 'ftp://' + ip + ':' + cfg.ports.ftp + '/';
    if (p.tftp) return 'tftp://' + ip + ':' + cfg.ports.tftp + '/';
    if (p.smb) {
      const sh = cfg.shares.find((s) => s.enabled && s.smb) || cfg.shares.find((s) => s.smb);
      return sh ? 'smb://' + ip + '/' + (sh.smb_name || 'CopyParty') : '—';
    }
    return '—';
  }

  function renderOverview() {
    if (!draft || !status) return;
    const running = !!status.running;
    const hero = $('#heroCard');
    if (hero) hero.classList.toggle('is-stopped', !running);

    const mode = running && status.active ? status.active.mode : draft.mode;
    const chip = $('#heroModeChip');
    if (chip) {
      chip.classList.toggle('is-overlay', modeUsesOverlay(mode));
      setIcon(chip.querySelector('use'), mode === 'overlay' ? 'i-globe' : mode === 'both' ? 'i-network' : 'i-wifi');
      const chipText = chip.querySelector('span');
      if (chipText) chipText.textContent = modeLabel(mode);
    }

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
      eyebrow = 'DEMO RUNNING';
      if (enabledShares.length === 1) title = '正在模拟共享「' + folderTitle(enabledShares[0].folder) + '」';
      else title = '正在模拟共享 ' + enabledShares.length + ' 个文件夹';
      url = (status.endpoints[0] && status.endpoints[0].url) || '—';
      const where = status.active ? (status.active.bind_display || '示例网卡') : '示例网卡';
      let accessNote = shownCfg.password ? '访问前需要输入密码（示例）。' : '当前未设置访问密码（示例）。';
      if (smbCount && !shownCfg.password) {
        accessNote = webCount
          ? '未设置访问密码；SMB 使用本机 Windows 账户登录（示例）。'
          : '仅 SMB 原生共享，使用本机 Windows 账户登录，按文件夹可单独允许匿名（示例）。';
      }
      const methods = [];
      if (webCount) methods.push(webCount + ' 个走网页 / WebDAV');
      if (smbCount) methods.push(smbCount + ' 个走 SMB');
      desc = '通过 ' + protoText + ' 访问 ' + where + '：' + (methods.join('，') || '暂无启用的文件夹') + '。' + accessNote + ' 所有地址仅为演示，不会真实连接。';
    } else {
      eyebrow = 'PAUSED';
      if (enabledShares.length === 1) title = '准备模拟共享「' + folderTitle(enabledShares[0].folder) + '」';
      else if (enabledShares.length > 1) title = '准备模拟共享 ' + enabledShares.length + ' 个文件夹';
      else title = '还没有设置共享内容';
      desc = '点击右上角的「启动模拟共享」或「应用到模拟运行」，按内存中的配置生成示例链接、二维码与模拟日志。';
      url = '—';
    }

    $('#heroEyebrow').textContent = eyebrow;
    $('#heroTitle').textContent = title;
    $('#heroDesc').textContent = desc;
    const heroUrl = $('#heroUrl');
    if (heroUrl) { heroUrl.textContent = url; heroUrl.title = url; }

    const hasEp = !!(status.endpoints[0] && status.endpoints[0].url);
    $('#btnCopyUrl').disabled = !hasEp;
    $('#btnOpenShare').disabled = !running;
    $('#btnCopyInfoHero').disabled = !(running && status.share_info);

    $('#statProtocols').textContent = protoText;
    let scopeText = modeLabel(draft.mode);
    if (running && status.active) scopeText = status.active.bind_display || modeLabel(status.active.mode);
    const statScope = $('#statScope');
    if (statScope) { statScope.textContent = scopeText; statScope.title = scopeText; }
    const statPw = $('#statPassword');
    if (statPw) statPw.textContent = shownCfg.password ? '已启用（示例）' : '未启用（示例）';

    const live = $('#qrLive');
    const liveText = $('#qrLiveText');
    if (live && liveText) {
      live.className = 'qr-live' + (running ? ' is-live' : '');
      liveText.textContent = running ? '已就绪（示例）' : '等待启动';
    }
  }

  // ---------------------------------------------------------------- 渲染：二维码

  function buildQrSvg(text) {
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
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img" aria-label="示例地址二维码"><rect width="' + total + '" height="' + total + '" fill="#ffffff"/><path d="' + d + '" fill="#0b1324"/></svg>';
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
      if (!list.length) sel.appendChild(new Option('暂无可用连接', ''));
      else list.forEach(function (e) { sel.appendChild(new Option(e.label, e.id)); });
    }
    if (!list.length) qrSelection = '';
    else if (!list.some((e) => e.id === qrSelection)) qrSelection = list[0].id;
    sel.disabled = !list.length;
    if (list.length && sel.value !== qrSelection) sel.value = qrSelection;

    const current = list.find((e) => e.id === qrSelection) || null;
    const url = current ? current.url : '';
    if (urlText) { urlText.textContent = url || '—'; urlText.title = url || ''; }
    if (btnCopy) btnCopy.disabled = !url;

    const phText = placeholder.querySelector('span');
    if (phText) {
      if (!list.length && status && status.running) phText.textContent = '当前协议不支持扫码，请到「连接与分享」复制示例地址';
      else phText.textContent = '启动模拟共享后生成示例二维码';
    }
    placeholder.hidden = !!url;
    box.hidden = !url;
    if (!url) {
      if (qrRendered) { box.textContent = ''; qrRendered = ''; }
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
      if (phText) phText.textContent = '二维码生成失败，请直接复制示例地址';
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
          '<label class="field-label" data-share-label="folder">文件夹路径（示例文本）</label>' +
          '<div class="input-group">' +
            '<input type="text" class="input mono" data-share-field="folder" placeholder="例如 D:\\ 或 D:\\资料" spellcheck="false">' +
            '<button type="button" class="btn btn-soft" data-share-action="pick"><svg class="icon"><use href="#i-folder"/></svg><span data-share-pick-label>填入示例</span></button>' +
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
          '<span class="share-anon-text"><b>允许匿名 SMB</b><small>仅用于演示配置；桌面版保存时会自动调整系统安全设置并在停止时恢复</small></span>' +
        '</label>' +
        '<div class="share-perm-line">' +
          '<span class="share-perm-tag">权限</span><span class="share-perm-val" data-share-summary="perms"></span>' +
          '<button type="button" class="link-btn" data-share-action="edit-perms">设置此文件夹权限 →</button>' +
        '</div>' +
      '</div>';

    const q = (sel) => root.querySelector(sel);
    const pickBtn = q('[data-share-action="pick"]');
    if (pickBtn) pickBtn.title = '填入一个示例路径（不会读取本机磁盘）';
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

  function statusShare(id) {
    const list = status && Array.isArray(status.shares) ? status.shares : [];
    return list.find((s) => s.id === id) || null;
  }

  function renderShareList(errs) {
    const listEl = $('#shareList');
    if (!listEl || !draft) return;
    const countChip = $('#shareCountChip');
    if (countChip) {
      countChip.textContent = draft.shares.length + ' / ' + MAX_SHARES;
      countChip.classList.toggle('is-invalid', !!errs.shares_empty);
    }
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
      btn.disabled = maxed || !!busy;
      const span = btn.querySelector('span');
      if (span) span.textContent = maxed ? '已达上限（' + MAX_SHARES + '）' : '添加文件夹';
    });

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
        if (ss.web_active) tags.push('网页已模拟');
        if (ss.smb_active) tags.push('SMB 已模拟');
      }
      dom.state.textContent = tags.join(' · ') || (status && status.running ? '未生效' : '未启动');
      dom.state.className = 'share-item-state' + (active ? ' is-live' : '');

      dom.fields.enabled.checked = sh.enabled;
      dom.fields.enabled.disabled = !!busy;
      setValue(dom.fields.folder, sh.folder);
      dom.fields.folder.disabled = !!busy;
      dom.fields.folder.classList.toggle('is-invalid', !!errs[key + 'folder']);
      dom.fields.web.checked = sh.web;
      dom.fields.web.disabled = !!busy;
      dom.fields.smb.checked = sh.smb;
      dom.fields.smb.disabled = !!busy;
      setValue(dom.fields.smb_name, sh.smb_name);
      dom.fields.smb_name.disabled = !!busy;
      dom.fields.smb_name.classList.toggle('is-invalid', !!errs[key + 'smb_name']);
      dom.fields.smb_anonymous.checked = sh.smb_anonymous;
      dom.fields.smb_anonymous.disabled = !!busy;

      const smbOn = sh.smb && draft.protocols.smb;
      dom.labels.smb_name.classList.toggle('is-inactive', !smbOn);
      dom.anonRow.classList.toggle('is-inactive', !smbOn);
      const nameHint = dom.hints.smb_name;
      if (errs[key + 'smb_name']) {
        nameHint.className = 'field-error';
        nameHint.textContent = errs[key + 'smb_name'];
      } else if (smbOn && sh.smb_name) {
        nameHint.className = 'field-hint';
        nameHint.textContent = '示例 SMB 地址：smb://<示例IP>/' + sh.smb_name;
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
      } else if (sh.folder && /^[A-Za-z]:\\?$/.test(sh.folder.trim())) {
        folderHint.className = 'field-hint is-ok';
        folderHint.textContent = '磁盘根目录示例，桌面版会自动使用规范根路径（如 D:\\）。本页不会读取真实磁盘。';
      } else {
        folderHint.className = 'field-hint';
        folderHint.textContent = '可直接输入示例路径，或点右侧按钮轮换填入；本页不会读取真实磁盘。';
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
            ? '仅走网页 / WebDAV / FTP，桌面版由 copyparty 内核提供。'
            : '仅走 Windows 原生 SMB，桌面版不依赖 copyparty 进程。';
      }

      dom.perms.textContent = describePerms(sh.permissions) + (sh.smb && draft.protocols.smb
        ? ' · SMB ' + (sh.permissions.some((p) => ['w', 'm', 'd'].indexOf(p) !== -1) ? '读写' : '只读')
        : '');
      dom.perms.classList.toggle('is-error-text', !!errs[key + 'perms']);

      const pickBtn = dom.root.querySelector('[data-share-action="pick"]');
      if (pickBtn) pickBtn.disabled = !!busy;
      const delBtn = dom.root.querySelector('[data-share-action="remove"]');
      if (delBtn) delBtn.disabled = !!busy;
    });
  }

  // ---------------------------------------------------------------- 渲染：共享范围与协议

  function fillAdapterSelect(sel, list, cur, kind, blocked) {
    if (!sel) return;
    const rec = list.find((a) => a.recommended) || list[0] || null;
    const missingBind = cur && !list.some((a) => a.ip === cur) ? cur : '';
    const optSig = [kind, list.map((a) => [a.ip, a.name, a.tag].join('~')).join(';'), missingBind].join('|');
    if (sel.dataset.sig !== optSig) {
      sel.dataset.sig = optSig;
      sel.textContent = '';
      if (!list.length) {
        const o = new Option(kind === 'overlay' ? '未检测到组网网卡' : '未检测到局域网网卡', '');
        o.disabled = true;
        sel.appendChild(o);
      } else {
        sel.appendChild(new Option(rec ? '自动选择（推荐：' + rec.name + ' · ' + rec.ip + '）' : '自动选择可用网卡', ''));
        list.forEach(function (a) {
          sel.appendChild(new Option(a.name + ' · ' + a.ip + (a.tag && a.tag !== '局域网' ? ' · ' + a.tag : ''), a.ip));
        });
        if (missingBind) sel.appendChild(new Option('原网卡（当前不可用）· ' + missingBind, missingBind));
      }
    }
    if (sel.value !== cur) sel.value = cur;
    if (sel.value !== cur) sel.value = '';
    sel.disabled = !list.length || blocked;
  }

  function renderAdapterUi(errs) {
    const both = draft.mode === 'both';
    const lanList = DEMO_NET.adapters.filter((a) => a.kind === 'lan');
    const overList = DEMO_NET.adapters.filter((a) => a.kind === 'overlay');
    const primaryKind = draft.mode === 'overlay' ? 'overlay' : 'lan';
    const primaryList = primaryKind === 'overlay' ? overList : lanList;

    const sel = $('#adapterSelect');
    fillAdapterSelect(sel, primaryList, draft.bind_ip, primaryKind, !!busy);
    if (sel) sel.classList.toggle('is-invalid', !!errs.adapter && !both);
    const lbl = $('#adapterLabel');
    if (lbl) lbl.textContent = both ? '局域网网卡（示例）' : '使用的网卡（示例）';

    const rowOverlay = $('#adapterRowOverlay');
    if (rowOverlay) rowOverlay.hidden = !both;
    const selOverlay = $('#adapterSelectOverlay');
    if (both && selOverlay) {
      fillAdapterSelect(selOverlay, overList, draft.bind_ip_overlay, 'overlay', !!busy);
      selOverlay.classList.toggle('is-invalid', !!errs.adapter);
    }
    const overlayEmpty = $('#overlayEmpty');
    if (overlayEmpty) overlayEmpty.hidden = !(modeUsesOverlay(draft.mode) && !overList.length);

    const hint = $('#adapterHint');
    if (hint) {
      if (errs.adapter) {
        hint.className = 'field-error';
        hint.textContent = errs.adapter;
      } else if (both) {
        hint.className = 'field-hint is-ok';
        hint.textContent = '局域网将通过 192.168.1.24、组网将通过 198.51.100.34 生成两组示例地址（桌面版同时监听两张网卡，组网优先 P2P 直连）。';
      } else if (draft.mode === 'overlay') {
        hint.className = 'field-hint is-ok';
        hint.textContent = '组网共享示例使用 198.51.100.34；桌面版优先走 P2P 直连，仅在直连失败时回落中继。';
      } else {
        hint.className = 'field-hint is-ok';
        hint.textContent = '局域网共享示例使用 192.168.1.24；示例网卡地址仅供演示，不代表本机真实网卡。';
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
      inp.disabled = !!busy;
      const card = inp.closest('.proto-card');
      if (card) card.classList.toggle('is-on', checked);
    });
    const warn = $('#protoWarn');
    const msgs = [errs.protocols, errs.portGeneral].filter(Boolean);
    if (warn) {
      warn.hidden = !msgs.length;
      const span = warn.querySelector('span');
      if (span) span.textContent = msgs.join('；');
    }
  }

  function renderPortsUi(errs) {
    const p = draft.protocols;
    const webActive = p.http || p.https || p.webdav;
    const setField = function (key, fieldSel, inputSel, errKey) {
      const field = $(fieldSel);
      const input = $(inputSel);
      const v = draft.ports[key];
      setValue(input, Number.isFinite(v) ? String(v) : '');
      input.classList.toggle('is-invalid', !!errs[errKey]);
      if (field) field.classList.toggle('is-disabled', input.disabled);
    };
    $('#portWeb').disabled = !webActive || !!busy;
    $('#portFtp').disabled = !p.ftp || !!busy;
    $('#portTftp').disabled = !p.tftp || !!busy;
    setField('web', '#portFieldWeb', '#portWeb', 'portWeb');
    setField('ftp', '#portFieldFtp', '#portFtp', 'portFtp');
    setField('tftp', '#portFieldTftp', '#portTftp', 'portTftp');
    const smbInput = $('#portSmb');
    if (smbInput) { smbInput.value = String(SMB_PORT); smbInput.disabled = true; }
    const smbField = $('#portFieldSmb');
    if (smbField) smbField.classList.toggle('is-disabled', !p.smb);
  }

  // ---------------------------------------------------------------- 渲染：权限与密码

  function findPreset(perms) {
    const key = canonicalPerms(perms).join('');
    const preset = PRESETS.find((p) => canonicalPerms(p.perms).join('') === key);
    return preset ? preset.id : '';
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
      sel.disabled = !sh || !!busy;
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
      inp.disabled = !sh || (k === 'r' && rLocked) || !!busy;
    });
    const activeId = sh ? findPreset(sh.permissions) : '';
    $$('#presetGrid .preset-card').forEach(function (card) {
      const on = card.dataset.preset === activeId;
      card.classList.toggle('is-active', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
      card.disabled = !sh || !!busy;
    });
    const sum = $('#permSummaryText');
    if (sum) {
      const permErr = errs['share:' + draft.shares.indexOf(sh) + ':perms'];
      if (permErr) {
        sum.textContent = permErr;
        sum.classList.add('is-error-text');
      } else {
        sum.textContent = sh ? '「' + folderTitle(sh.folder) + '」：' + describePerms(sh.permissions) : '尚未选择文件夹';
        sum.classList.remove('is-error-text');
      }
    }
  }

  function renderPasswordUi(errs) {
    const enabled = draft.password.length > 0;
    const toggle = $('#pwEnabled');
    if (toggle) { toggle.checked = enabled; toggle.disabled = !!busy; }

    const input = $('#passwordInput');
    if (input) {
      if (document.activeElement !== input) input.value = draft.password;
      input.disabled = !enabled || !!busy;
      input.type = pwVisible ? 'text' : 'password';
      input.classList.toggle('is-invalid', !!errs.password);
    }
    const eye = $('#btnTogglePw');
    if (eye) {
      eye.disabled = !enabled || !!busy;
      setIcon(eye.querySelector('use'), pwVisible ? 'i-eye-off' : 'i-eye');
      eye.title = pwVisible ? '隐藏密码' : '显示密码';
    }
    const gen = $('#btnGenPw');
    if (gen) gen.disabled = !!busy;

    const extra = $('#pwExtra');
    if (extra) extra.hidden = !(draft.protocols.ftp || draft.protocols.tftp);
    const smbExtra = $('#smbPwExtra');
    if (smbExtra) smbExtra.hidden = !draft.protocols.smb;

    const errEl = $('#pwError');
    if (errEl) { errEl.hidden = !errs.password; errEl.textContent = errs.password || ''; }

    const hint = $('#pwHint');
    if (hint) {
      if (!enabled) {
        hint.className = 'field-hint';
        hint.textContent = '未启用密码：同一网络内知道地址即可访问（示例）。';
      } else if (errs.password) {
        hint.className = 'field-hint';
        hint.textContent = '访客需要输入这个密码才能访问共享（示例）。';
      } else {
        hint.className = 'field-hint is-ok';
        hint.textContent = '已启用密码（' + draft.password.trim().length + ' 个字符）：访客需要先输入密码才能访问（示例）。';
      }
    }
    const pwSummary = $('#pwSummaryText');
    if (pwSummary) {
      if (!enabled) pwSummary.textContent = '访问密码：未启用，同一网络内可直接访问';
      else if (errs.password) pwSummary.textContent = '访问密码：' + errs.password;
      else pwSummary.textContent = '访问密码：已启用，访客需要先输入密码';
    }
  }

  function renderFtpAuthUi(errs) {
    const toggle = $('#ftpAuthEnabled');
    if (!toggle) return;
    const ftpOn = !!draft.protocols.ftp;
    const enabled = !!draft.ftp_user.trim();
    toggle.checked = enabled;
    toggle.disabled = !!busy || !ftpOn;

    const fields = $('#ftpAuthFields');
    if (fields) fields.hidden = !enabled;
    const user = $('#ftpUserInput');
    const pw = $('#ftpPasswordInput');
    if (document.activeElement !== user) user.value = draft.ftp_user;
    if (document.activeElement !== pw) pw.value = draft.ftp_password;
    user.disabled = !enabled || !!busy;
    pw.disabled = !enabled || !!busy;
    pw.type = ftpPwVisible ? 'text' : 'password';
    user.classList.toggle('is-invalid', !!errs.ftpUser);
    pw.classList.toggle('is-invalid', !!errs.ftpPassword);

    const eye = $('#btnToggleFtpPw');
    const gen = $('#btnGenFtpPw');
    eye.disabled = !enabled || !!busy;
    gen.disabled = !enabled || !!busy;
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
    else if (errs.ftpUser || errs.ftpPassword) hint.textContent = '请填好账号密码后再应用配置。';
    else {
      hint.className = 'field-hint is-ok';
      hint.textContent = 'FTP 客户端用「' + draft.ftp_user.trim() + '」和上面的密码登录；网页 / WebDAV 也会要求账号密码（示例）。';
    }
    const note = $('#ftpAuthNote');
    if (note) note.hidden = !ftpOn;
  }

  function renderSummaryMode() {
    const el = $('#summaryModeText');
    if (!el || !draft || !status) return;
    if (status.running && status.active) {
      el.textContent = '模拟生效：' + modeLabel(status.active.mode) + ' · ' + (status.active.bind_display || '示例网卡') +
        (status.active.use_copyparty === false ? ' · 仅 SMB 原生共享' : '');
    } else {
      el.textContent = '保存后模拟：' + modeLabel(draft.mode) + ' · ' + protoLabel(draft.protocols);
    }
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
    actions.appendChild(iconBtn('i-copy', '复制示例地址', function () {
      copyText(ep.url, '已复制示例 ' + (ep.badge || '') + ' 地址');
    }));
    if (ep.kind === 'smb' && ep.unc) {
      actions.appendChild(iconBtn('i-folder', '复制 Windows 示例路径（' + ep.unc + '）', function () {
        copyText(ep.unc, '已复制 Windows 示例路径 ' + ep.unc);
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
        empty.textContent = '启动模拟共享后，这里会按内存配置列出每个文件夹、每种共享方式对应的示例地址。';
        listEl.appendChild(empty);
      } else {
        eps.forEach(function (ep) { listEl.appendChild(buildEndpointRow(ep)); });
      }
    }
    const info = $('#shareInfo');
    const text = running && status.share_info ? status.share_info : '应用配置后，这里会生成示例分享信息（地址、协议、密码与权限）。';
    if (info.textContent !== text) info.textContent = text;
    info.classList.toggle('is-empty', !(running && status.share_info));
    $('#btnCopyInfo').disabled = !(running && status.share_info);
  }

  // ---------------------------------------------------------------- 渲染：日志

  function renderLogs(forceScroll) {
    const view = $('#logView');
    if (!view) return;
    const text = logs.length ? logs.join('\n') : '（内存日志为空，点击「启动模拟共享」或「应用到模拟运行」开始记录）';
    const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 56;
    if (view.textContent !== text) {
      view.textContent = text;
      if (forceScroll || nearBottom) view.scrollTop = view.scrollHeight;
    }
    const tag = $('#logStateTag');
    if (tag) {
      const state = status ? status.state : 'stopped';
      tag.textContent = state === 'running' ? '模拟运行中 · 仅内存' : '模拟未启动 · 仅内存';
      tag.className = 'log-state' + (state === 'running' ? ' is-live' : '');
    }
  }

  // ---------------------------------------------------------------- 渲染总入口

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
    renderConnectUi();
    renderNavShares();
    renderMcpUi();
    renderMounts();
    renderMountEnv();
    renderLogs(false);
  }

  // ---------------------------------------------------------------- 内存写操作

  function showValidation(errs) {
    const msgs = Object.keys(errs).map((k) => errs[k]);
    addAlert('warn', '请先修正以下问题', msgs.join('；'), 'validation');
    toast(msgs[0] || '请检查填写的内容', 'warn', 3600);
    focusFirstError(errs);
  }

  function saveDraft() {
    if (busy || !draft) return false;
    const errs = computeErrors();
    if (Object.keys(errs).length) {
      renderAll();
      showValidation(errs);
      return false;
    }
    removeAlert('validation');
    busy = 'save';
    renderAll();
    uptimeStart = Date.now();
    const enabled = draft.shares.filter((s) => s.enabled);
    status = buildStatus(draft, true);
    draft = normalizeCfg(status.config);
    dirty = computeDirty();
    logLine('已应用内存配置：' + enabled.length + ' 个文件夹，范围 ' + modeLabel(draft.mode) + '，协议 ' + protoLabel(draft.protocols));
    logLine('生成 ' + status.endpoints.length + ' 条示例连接地址（未启动任何真实服务）');
    busy = null;
    renderAll();
    renderLogs(true);
    toast('已应用配置并生成示例地址与二维码（仅内存）', 'success');
    return true;
  }

  function stopSimulation() {
    if (busy || !status) return;
    busy = 'toggle';
    status = buildStatus(status.config, false);
    dirty = computeDirty();
    logLine('已停止模拟共享，示例连接与二维码已清空（内存状态保留）');
    busy = null;
    renderAll();
    renderLogs(true);
    toast('已停止模拟共享', 'info');
  }

  function onToggleService() {
    if (busy || !status) return;
    if (status.running) stopSimulation();
    else saveDraft();
  }

  function onShareEnabledToggle(id, checked) {
    if (!draft || busy) { renderShareList(computeErrors()); return; }
    const sh = findShare(id);
    if (!sh) return;
    sh.enabled = !!checked;
    if (dirty) {
      onDraftChanged();
      toast('有未应用的修改，启用状态将在点「应用到模拟运行」后生效', 'info', 2800);
      return;
    }
    status = buildStatus(draft, status.running);
    draft = normalizeCfg(status.config);
    dirty = computeDirty();
    logLine('「' + folderTitle(sh.folder) + '」已' + (checked ? '启用' : '停用') + '（仅内存）');
    renderAll();
    renderLogs(true);
    if (status.running) toast('「' + folderTitle(sh.folder) + '」已' + (checked ? '启用' : '停用'), 'success', 2400);
  }

  // ---------------------------------------------------------------- 字段事件

  function findShare(id) {
    return draft && draft.shares ? (draft.shares.find((s) => s.id === id) || null) : null;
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

  function onModeClick(mode) {
    if (!draft || busy) return;
    if (MODES.indexOf(mode) === -1) mode = 'lan';
    if (draft.mode === mode) return;
    draft.mode = mode;
    if (mode !== 'both') draft.bind_ip_overlay = '';
    onDraftChanged();
    if (mode === 'overlay') openModal();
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
      toast('已开启 SMB：桌面版保存时会自动创建 Windows 共享、固定 TCP 445 并放行防火墙', 'info', 4000);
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
    const preset = PRESETS.find((p) => p.id === id);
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
        toast('已生成随机密码（仅保存在当前浏览器内存中）', 'info', 2600);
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
      toast('已生成 FTP 账号与随机密码（仅浏览器内存）', 'info', 2600);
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
    toast('已生成新的 FTP 随机密码（仅浏览器内存）', 'success', 2200);
  }

  function addShare() {
    if (!draft || busy) return;
    if (draft.shares.length >= MAX_SHARES) return;
    const taken = new Set(draft.shares.map((s) => s.id));
    const sh = normalizeShare({
      id: newShareId(taken),
      folder: SAMPLE_FOLDERS[draft.shares.length % SAMPLE_FOLDERS.length],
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
    if (dom && dom.fields.folder) try { dom.fields.folder.focus(); } catch (err) { /* ignore */ }
  }

  function removeShare(id) {
    if (!draft || busy) return;
    const idx = draft.shares.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const sh = draft.shares[idx];
    if (!window.confirm('确认从示例列表中移除「' + (folderTitle(sh.folder) || '此文件夹') + '」吗？\n这只是内存中的示例配置，不涉及任何真实文件。')) return;
    draft.shares.splice(idx, 1);
    shareDom.delete(id);
    if (permFocusId === id) permFocusId = draft.shares.length ? draft.shares[0].id : '';
    onDraftChanged();
  }

  function fillSampleFolder(id) {
    const sh = findShare(id);
    if (!sh) return;
    const cur = SAMPLE_FOLDERS.indexOf(sh.folder);
    sh.folder = SAMPLE_FOLDERS[(cur + 1) % SAMPLE_FOLDERS.length];
    permFocusId = sh.id;
    onDraftChanged();
    toast('已填入示例路径：' + sh.folder + '（不会读取真实磁盘）', 'info', 2600);
  }

  function onShareFieldChange(id, field, value, checked) {
    const sh = findShare(id);
    if (!sh) return;
    if (field === 'enabled') { onShareEnabledToggle(id, checked); return; }
    if (field === 'folder' || field === 'smb_name') {
      sh[field] = value;
    } else if (field === 'web' || field === 'smb' || field === 'smb_anonymous') {
      sh[field] = !!checked;
      if (field === 'smb' && checked && !draft.protocols.smb) {
        draft.protocols.smb = true;
        toast('已同时开启全局 SMB 协议（桌面版会自动放行 TCP 445 防火墙）', 'info', 3600);
      }
      if (field === 'web' && checked && !WEB_PROTOS.some((k) => draft.protocols[k])) {
        draft.protocols.http = true;
        toast('已同时开启 HTTP 协议，供网页 / WebDAV 使用', 'info', 3200);
      }
      if (field === 'smb_anonymous' && checked) {
        toast('已允许此文件夹匿名 SMB：仅在可信网络中使用（本页仅为演示）', 'warn', 4200);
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
      else if (action === 'pick') fillSampleFolder(id);
      else if (action === 'edit-perms') {
        permFocusId = id;
        if (activeSection !== 'access') setActiveSection('access', true);
        renderAll();
        const sel = $('#permShareSelect');
        if (sel) try { sel.focus(); } catch (err) { /* ignore */ }
      }
    });
  }

  // ---------------------------------------------------------------- 导航与弹窗

  function setActiveSection(id, force) {
    const sec = document.getElementById(id);
    if (!sec || !sec.classList.contains('panel-section')) return;
    const changed = activeSection !== id;
    activeSection = id;
    $$('.panel-section').forEach(function (s) { s.classList.toggle('is-active', s.id === id); });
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
    if (ps && ps.textContent !== s) { ps.textContent = s; ps.title = s; }
    document.title = t ? t + ' · CopyParty 面板 在线静态版' : 'CopyParty 面板 · 在线静态版';
    if (changed || force) {
      try { window.scrollTo(0, 0); } catch (err) { /* ignore */ }
    }
    renderNavShares();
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

  // ---------------------------------------------------------------- v3: 侧栏服务列表 / 挂载 / MCP（内存演示）

  function renderNavShares() {
    const box = $('#navShares');
    if (!box || !draft) return;
    const active = new Map((status && Array.isArray(status.shares) ? status.shares : []).map((x) => [x.id, x]));
    const prot = draft.protocols || {};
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

  // ---- 内存挂载模型
  let mountsMem = [];
  let highlightShareId = null;
  const MOUNT_TYPE_NAMES = { webdav: 'WebDAV', ftp: 'FTP', sftp: 'SFTP', smb: 'SMB' };

  function nextDriveMem() {
    const used = new Set(mountsMem.map((m) => m.drive));
    for (const ch of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      if (!used.has(ch)) return ch;
    }
    return '';
  }

  function renderMounts() {
    const list = $('#mountList');
    const empty = $('#mountEmptyHint');
    if (!list) return;
    if (empty) empty.hidden = mountsMem.length > 0;
    list.innerHTML = '';
    mountsMem.forEach(function (m) {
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
      card.querySelector('.mount-name').textContent = m.name || (MOUNT_TYPE_NAMES[m.type] || m.type);
      card.querySelector('.mount-target').textContent = (MOUNT_TYPE_NAMES[m.type] || m.type) + ' · ' + m.target;
      const state = card.querySelector('.mount-state');
      state.textContent = m.mounted ? '已挂载（演示）' : '未挂载';
      state.classList.toggle('is-on', !!m.mounted);
      card.querySelector('[data-mount-action="toggle"]').textContent = m.mounted ? '卸载' : '挂载';
      card.querySelector('[data-mount-action="toggle"]').addEventListener('click', function () {
        m.mounted = !m.mounted;
        logLine('挂载演示：' + m.drive + ': ' + (m.mounted ? '已挂载' : '已卸载') + ' → ' + m.target);
        toast('（演示）盘符 ' + m.drive + ': 已' + (m.mounted ? '挂载' : '卸载'), m.mounted ? 'success' : 'info', 2600);
        renderMounts();
      });
      card.querySelector('[data-mount-action="remove"]').addEventListener('click', function () {
        mountsMem = mountsMem.filter((x) => x.id !== m.id);
        logLine('挂载演示：已删除 ' + m.drive + ': ' + m.target);
        renderMounts();
      });
      list.appendChild(card);
    });
  }

  function renderMountEnv() {
    const used = new Set(mountsMem.map((m) => m.drive));
    let free = '';
    for (const ch of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      if (!used.has(ch)) { free = ch; break; }
    }
    const el = $('#mountFreeDrive');
    if (el) el.textContent = free ? free + ':' : '无';
  }

  // ---- MCP 演示
  const MCP_DEMO_PORT = 39250;
  const MCP_DEMO_TOKEN = 'demo-' + Math.random().toString(36).slice(2, 10) + '-' + Math.random().toString(36).slice(2, 10);

  function renderMcpUi() {
    if (!draft) return;
    const mcp = draft.mcp || normalizeMcp(null);
    const en = $('#mcpEnabled');
    const lan = $('#mcpAllowLan');
    const ov = $('#mcpAllowOverlay');
    if (en) en.checked = !!mcp.enabled;
    if (lan) lan.checked = !!mcp.allow_lan;
    if (ov) ov.checked = !!mcp.allow_overlay;
    const urlsBox = $('#mcpUrls');
    if (urlsBox) {
      urlsBox.innerHTML = '';
      if (!mcp.enabled) {
        const p = document.createElement('p');
        p.className = 'field-hint';
        p.textContent = 'MCP 服务已关闭（演示开关）。';
        urlsBox.appendChild(p);
      } else {
        const urls = ['http://127.0.0.1:' + MCP_DEMO_PORT + '/mcp'];
        const tags = ['本机'];
        DEMO_NET.adapters.forEach(function (a) {
          if (a.kind === 'lan' && !mcp.allow_lan) return;
          if (a.kind === 'overlay' && !mcp.allow_overlay) return;
          urls.push('http://' + a.ip + ':' + MCP_DEMO_PORT + '/mcp');
          tags.push((a.kind === 'lan' ? '局域网（示例）' : '组网（示例）'));
        });
        urls.forEach(function (u, idx) {
          const row = document.createElement('div');
          row.className = 'mcp-url-row';
          const tag = document.createElement('span');
          tag.className = 'mcp-url-tag';
          tag.textContent = tags[idx];
          const code = document.createElement('code');
          code.textContent = u;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'icon-btn';
          btn.title = '复制地址';
          btn.innerHTML = '<svg class="icon"><use href="#i-copy"/></svg>';
          btn.addEventListener('click', function () { copyText(u, '已复制示例 MCP 地址'); });
          row.appendChild(tag);
          row.appendChild(code);
          row.appendChild(btn);
          urlsBox.appendChild(row);
        });
      }
    }
    const tokenEl = $('#mcpToken');
    if (tokenEl) tokenEl.textContent = MCP_DEMO_TOKEN.slice(0, 8) + '…' + MCP_DEMO_TOKEN.slice(-6);
    const ex = $('#mcpExample');
    if (ex) {
      const cfg = {
        mcpServers: {
          copyparty: {
            url: 'http://127.0.0.1:' + MCP_DEMO_PORT + '/mcp',
            headers: { Authorization: 'Bearer <在桌面版「MCP 与远程」页复制真实令牌>' },
          },
        },
      };
      ex.textContent = JSON.stringify(cfg, null, 2);
    }
  }

  function buildMcpJsonDemo() {
    return {
      mcpServers: {
        copyparty: {
          url: 'http://127.0.0.1:' + MCP_DEMO_PORT + '/mcp',
          headers: { Authorization: 'Bearer ' + MCP_DEMO_TOKEN },
        },
      },
    };
  }

  // ---- 新建配置向导
  function openWizard(id) {
    const m = document.getElementById(id);
    if (m) m.hidden = false;
  }

  function closeWizard(id) {
    const m = document.getElementById(id);
    if (m) m.hidden = true;
  }

  function saveNewShareWizard() {
    if (!draft) return;
    const folderEl = $('#wizShareFolder');
    const hint = $('#wizShareFolderHint');
    const folder = (folderEl.value || '').trim();
    if (!folder) {
      hint.textContent = '请填写要共享的文件夹路径';
      hint.classList.add('is-error');
      folderEl.focus();
      return;
    }
    const fkey = folder.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
    if (draft.shares.some(function (sh) {
      return String(sh.folder || '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase() === fkey;
    })) {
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
    const taken = new Set(draft.shares.map((x) => x.id));
    const item = normalizeShare({ folder: folder, enabled: true, permissions: perms, web: web, smb: smb, smb_name: ($('#wizShareSmbName').value || '').trim(), smb_anonymous: $('#wizShareAnon').checked }, taken);
    draft.shares.push(item);
    closeWizard('modalNewShare');
    folderEl.value = '';
    $('#wizShareSmbName').value = '';
    $('#wizShareAnon').checked = false;
    $('#wizShareWeb').checked = true;
    $('#wizShareSmb').checked = false;
    $$('#wizPermRow input').forEach(function (i) { i.checked = i.value === 'r' || i.value === 'w'; });
    highlightShareId = item.id;
    status = buildStatus(draft, draft.share_enabled && status && status.running);
    dirty = computeDirty();
    logLine('新建连接（内存演示）：' + folder + ' · ' + (web ? '网页/WebDAV' : '') + (web && smb ? ' + ' : '') + (smb ? 'SMB' : ''));
    toast('新连接已创建（仅保存在浏览器内存中）', 'success', 3000);
    setActiveSection('share', true);
    renderAll();
  }

  function saveNewMountWizard() {
    const mtype = $('#wizMountType').value || 'webdav';
    const target = ($('#wizMountTarget').value || '').trim();
    if (!target) {
      toast('请填写挂载地址', 'warn', 2600);
      $('#wizMountTarget').focus();
      return;
    }
    const drive = ($('#wizMountDrive').value || '') || nextDriveMem();
    if (!drive) {
      toast('没有空闲盘符可用了（D–Z 全部被占用）', 'warn', 2600);
      return;
    }
    const used = new Set(mountsMem.map((m) => m.drive));
    if (used.has(drive)) {
      toast('盘符 ' + drive + ': 已被其他挂载使用', 'warn', 2600);
      return;
    }
    closeWizard('modalNewMount');
    mountsMem.push({
      id: 'm' + Math.random().toString(36).slice(2, 10),
      type: mtype,
      target: target,
      user: ($('#wizMountUser').value || '').trim(),
      hasPw: !!$('#wizMountPassword').value,
      drive: drive,
      name: ($('#wizMountName').value || '').trim() || (MOUNT_TYPE_NAMES[mtype] || mtype) + ' ' + drive + ':',
      mounted: true,
    });
    $('#wizMountPassword').value = '';
    $('#wizMountTarget').value = '';
    logLine('新建挂载（内存演示）：' + drive + ': ← ' + (MOUNT_TYPE_NAMES[mtype] || mtype) + ' ' + target);
    toast('（演示）盘符 ' + drive + ': 挂载成功。真实挂载请使用 Windows 桌面版', 'success', 4200);
    setActiveSection('mounts', true);
    renderMounts();
    renderMountEnv();
  }

  function renderWizardMountEnv() {
    renderMountEnv();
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
    const mtype = ($('#wizMountType') || {}).value || 'webdav';
    const target = $('#wizMountTarget');
    if (target) target.placeholder = mtype === 'smb'
      ? '\\\\198.51.100.34\\Media'
      : (mtype === 'webdav' ? 'http://198.51.100.34:3923/Media/' : (mtype === 'ftp' ? '198.51.100.34 或 ftp://198.51.100.34' : '198.51.100.34 或 sftp://198.51.100.34'));
    const hint = $('#wizMountTargetHint');
    if (hint) {
      hint.textContent = mtype === 'smb'
        ? '格式 \\主机\\共享名；端口固定 445'
        : (mtype === 'webdav' ? '填完整 URL（含端口与子目录）' : '填 主机 或 主机:端口');
    }
    const envRow = $('#wizWinfspRow');
    if (envRow) envRow.hidden = mtype === 'smb';
    const envHint = $('#wizMountEnvHint');
    if (envHint) {
      envHint.textContent = mtype === 'smb'
        ? 'SMB 挂载使用 Windows 原生能力，账号留空时使用当前 Windows 登录身份。'
        : '桌面版会在 WinFsp 未安装时提示一键安装。';
    }
  }


  // ---------------------------------------------------------------- 事件绑定

  function bindEvents() {
    $$('.nav-item').forEach(function (a) {
      a.addEventListener('click', function (e) { onNavClick(e, a.dataset.nav); });
    });
    const brand = $('.brand');
    if (brand) brand.addEventListener('click', function (e) { onNavClick(e, 'overview'); });
    window.addEventListener('hashchange', function () {
      const h = (location.hash || '').replace('#', '');
      if (h && document.getElementById(h) && h !== activeSection) setActiveSection(h, true);
    });

    $('#btnSave').addEventListener('click', saveDraft);
    $('#btnToggleService').addEventListener('click', onToggleService);

    $('#btnCopyUrl').addEventListener('click', function () {
      const ep = status && status.endpoints && status.endpoints[0];
      if (ep) copyText(ep.url, '已复制示例访问地址');
    });
    $('#btnOpenShare').addEventListener('click', function () { setActiveSection('connect', true); });
    $('#btnCopyInfoHero').addEventListener('click', function () {
      if (status && status.share_info) copyText(status.share_info, '已复制示例分享信息');
    });
    $('#qrSelect').addEventListener('change', function (e) {
      qrSelection = e.target.value;
      renderQr();
    });
    $('#btnCopyQr').addEventListener('click', function () {
      const list = (status && status.qr_endpoints) || [];
      const cur = list.find((e) => e.id === qrSelection);
      if (cur) copyText(cur.url, '已复制二维码对应的示例地址');
    });

    bindShareListEvents();
    const addTop = $('#btnAddShare');
    const addBottom = $('#btnAddShareBottom');
    if (addTop) addTop.addEventListener('click', addShare);
    if (addBottom) addBottom.addEventListener('click', addShare);
    $$('.mode-card').forEach(function (card) {
      card.addEventListener('click', function () { onModeClick(card.dataset.mode); });
    });
    $('#adapterSelect').addEventListener('change', function (e) {
      if (!draft) return;
      draft.bind_ip = e.target.value || '';
      onDraftChanged();
    });
    const selOverlay = $('#adapterSelectOverlay');
    if (selOverlay) selOverlay.addEventListener('change', function (e) {
      if (!draft) return;
      draft.bind_ip_overlay = e.target.value || '';
      onDraftChanged();
    });
    $('#btnRescanNet').addEventListener('click', function () {
      toast('示例网卡已重新生成（192.168.1.24 / 198.51.100.34）', 'info', 2600);
      logLine('重新生成示例网卡列表（未探测本机真实网卡）');
      renderLogs(true);
    });
    $('#btnOverlayGuide').addEventListener('click', openModal);

    $$('input[data-proto-toggle]').forEach(function (inp) {
      inp.addEventListener('change', function () { onProtoToggle(inp.dataset.protoToggle, inp.checked); });
    });
    $('#portWeb').addEventListener('input', function (e) { onPortInput('web', e.target.value); });
    $('#portFtp').addEventListener('input', function (e) { onPortInput('ftp', e.target.value); });
    $('#portTftp').addEventListener('input', function (e) { onPortInput('tftp', e.target.value); });

    const permShareSelect = $('#permShareSelect');
    if (permShareSelect) permShareSelect.addEventListener('change', function (e) {
      permFocusId = e.target.value;
      renderAll();
    });
    $$('#presetGrid .preset-card').forEach(function (card) {
      card.addEventListener('click', function () { onPresetClick(card.dataset.preset); });
    });
    $$('#permList input[data-perm]').forEach(function (inp) {
      inp.addEventListener('change', function () { onPermToggle(inp.dataset.perm, inp.checked); });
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

    // FTP 独立账号（仅内存状态）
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

    $('#btnCopyInfo').addEventListener('click', function () {
      if (status && status.share_info) copyText(status.share_info, '已复制示例分享信息');
    });
    $('#btnRefreshLogs').addEventListener('click', function () {
      renderLogs(true);
      toast('内存日志已刷新', 'info', 1800);
    });
    $('#btnCopyLogs').addEventListener('click', function () {
      const text = logs.join('\n');
      if (text) copyText(text, '已复制内存日志');
      else toast('暂无日志内容', 'info');
    });

    const downloadBtns = [$('#btnDownload'), $('#btnOpenRepo')].filter(Boolean);
    downloadBtns.forEach(function (el) {
      if (el.tagName === 'A') {
        el.href = REPO_URL;
      } else {
        el.addEventListener('click', function () {
          window.open(REPO_URL, '_blank', 'noopener,noreferrer');
        });
      }
    });

    $$('[data-close-modal]').forEach(function (el) { el.addEventListener('click', closeModal); });
    $('#btnRescanModal').addEventListener('click', function () {
      toast('在线静态版仅使用示例网卡，无需真实组网配置', 'info', 2600);
      closeModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeModal(); closeWizard('modalNewShare'); closeWizard('modalNewMount'); }
    });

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
    const btnWizShareSave = $('#btnWizShareSave');
    if (btnWizShareSave) btnWizShareSave.addEventListener('click', saveNewShareWizard);
    const btnWizMountSave = $('#btnWizMountSave');
    if (btnWizMountSave) btnWizMountSave.addEventListener('click', saveNewMountWizard);
    const wizType = $('#wizMountType');
    if (wizType) wizType.addEventListener('change', renderWizardMountEnv);
    const btnInstall = $('#btnInstallWinfsp');
    if (btnInstall) btnInstall.addEventListener('click', function () {
      toast('（演示）桌面版会在此一键安装 WinFsp 驱动；在线版不进行任何安装', 'info', 3200);
    });

    // MCP 演示开关
    const mcpEnabled = $('#mcpEnabled');
    const mcpLan = $('#mcpAllowLan');
    const mcpOverlay = $('#mcpAllowOverlay');
    if (mcpEnabled) mcpEnabled.addEventListener('change', function (e) { if (draft) { draft.mcp.enabled = e.target.checked; onDraftChanged(); } });
    if (mcpLan) mcpLan.addEventListener('change', function (e) { if (draft) { draft.mcp.allow_lan = e.target.checked; onDraftChanged(); } });
    if (mcpOverlay) mcpOverlay.addEventListener('change', function (e) { if (draft) { draft.mcp.allow_overlay = e.target.checked; onDraftChanged(); } });
    const btnCopyToken = $('#btnCopyMcpToken');
    if (btnCopyToken) btnCopyToken.addEventListener('click', function () { copyText(MCP_DEMO_TOKEN, '已复制演示令牌（仅内存）'); });
    const btnCopyMcpJson = $('#btnCopyMcpJson');
    if (btnCopyMcpJson) btnCopyMcpJson.addEventListener('click', function () {
      copyText(JSON.stringify(buildMcpJsonDemo(), null, 2), '已复制 MCP JSON（演示令牌，仅内存）');
    });
  }

  // ---------------------------------------------------------------- 初始化

  function init() {
    bindEvents();
    draft = defaultConfig();
    status = buildStatus(draft, false);
    dirty = computeDirty();
    permFocusId = draft.shares.length ? draft.shares[0].id : '';
    logLine('在线静态版已加载：全部配置与日志仅保存在当前浏览器内存中，刷新即清空');
    const hash = (location.hash || '').replace('#', '');
    setActiveSection(hash && document.getElementById(hash) ? hash : 'overview', true);
    renderAll();
    renderLogs(true);
  }

  window.__cpPanelOnline = {
    get status() { return status; },
    get draft() { return draft; },
    get dirty() { return dirty; },
    get logs() { return logs.slice(); },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
