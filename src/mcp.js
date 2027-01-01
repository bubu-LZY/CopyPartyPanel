'use strict';
// 内置 MCP 服务（Streamable HTTP，JSON-RPC 2.0），与面板共用 HTTP 端口，路径 /mcp
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PERM_KEYS = ['r', 'w', 'm', 'd'];

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function permString(perms, fallback = 'rwmd') {
  if (Array.isArray(perms)) {
    const out = perms.map(String).filter((p) => PERM_KEYS.includes(p));
    if (!out.length) throw new Error('permissions 至少要包含 r/w/m/d 之一');
    return [...new Set(out)].join('');
  }
  if (typeof perms === 'string' && perms.length) {
    return perms.split('').filter((p) => PERM_KEYS.includes(p)).join('') || fallback;
  }
  return fallback;
}

const TOOLS = [
  {
    name: 'get_status',
    description: '查询面板与共享服务状态：是否运行、端口、全部连接与访问地址、挂载状态、开机自启、数据目录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_network',
    description: '列出本机网卡（名称、IPv4、前缀、MAC），用于在 update_settings 里选择 bindIps。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_connections',
    description: '列出全部共享连接（文件夹）及其启用状态、权限、协议、开机自动运行开关。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_connection_info',
    description: '查询连接的可访问地址（HTTP/WebDAV/FTP/SFTP/SMB）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: '连接 id，可省略返回全部' } }, additionalProperties: false },
  },
  {
    name: 'add_connection',
    description: '新增一个共享连接：文件夹、名称、权限（r 读 / w 写 / m 移动 / d 删除）、协议（http/webdav/ftp/sftp/smb）、开机自动运行。',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: '本地文件夹完整路径，如 D:\\Media' },
        name: { type: 'string', description: '连接显示名，留空按文件夹名自动生成' },
        permissions: { type: 'array', items: { type: 'string', enum: PERM_KEYS }, description: '权限组合，默认 rwmd' },
        protocols: {
          type: 'object',
          properties: { http: { type: 'boolean' }, webdav: { type: 'boolean' }, ftp: { type: 'boolean' }, sftp: { type: 'boolean' }, smb: { type: 'boolean' } },
          additionalProperties: false,
        },
        smbName: { type: 'string', description: 'SMB 共享名，留空自动生成' },
        autoStart: { type: 'boolean', description: '开机静默启动时是否自动运行（默认 true）' },
        enabled: { type: 'boolean', description: '是否启用（默认 true）' },
      },
      required: ['folder'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_connection',
    description: '修改已有连接：文件夹、名称、权限、协议、SMB 名称、开机自动运行、启用状态。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        folder: { type: 'string' },
        name: { type: 'string' },
        permissions: { type: 'array', items: { type: 'string', enum: PERM_KEYS } },
        protocols: {
          type: 'object',
          properties: { http: { type: 'boolean' }, webdav: { type: 'boolean' }, ftp: { type: 'boolean' }, sftp: { type: 'boolean' }, smb: { type: 'boolean' } },
          additionalProperties: false,
        },
        smbName: { type: 'string' },
        autoStart: { type: 'boolean' },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_connection',
    description: '删除一个共享连接（按 id，只删配置不删文件）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'set_connection_enabled',
    description: '启用或停用一个连接（保留配置，只切换开关）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['id', 'enabled'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_service_enabled',
    description: '启动或停止整个共享服务（全局开关）。',
    inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false },
  },
  {
    name: 'update_settings',
    description: '修改全局设置：监听网卡 bindIps（空数组=全部网卡）、端口 ports、匿名访问 anonymous、账号 users、MCP 开关 mcp。',
    inputSchema: {
      type: 'object',
      properties: {
        bindIps: { type: 'array', items: { type: 'string' }, description: '要监听的网卡 IP 列表，空数组表示全部网卡' },
        ports: {
          type: 'object',
          properties: { web: { type: 'integer' }, ftp: { type: 'integer' }, sftp: { type: 'integer' } },
          additionalProperties: false,
        },
        anonymous: { type: 'boolean', description: '是否允许匿名访问' },
        users: {
          type: 'array',
          items: { type: 'object', properties: { name: { type: 'string' }, pass: { type: 'string' } }, required: ['name'] },
          description: '访问账号列表',
        },
        mcp: {
          type: 'object',
          properties: { enabled: { type: 'boolean' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_logs',
    description: '读取最近的运行日志。',
    inputSchema: { type: 'object', properties: { tail: { type: 'integer', description: '返回最近多少行，默认 50' } }, additionalProperties: false },
  },
  {
    name: 'set_autostart',
    description: '设置/取消「登录 Windows 后自动启动程序（静默到托盘）」。',
    inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false },
  },
  {
    name: 'list_mounts',
    description: '列出全部盘符挂载项及其挂载状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'create_mount',
    description: '新增盘符挂载：type（webdav/ftp/sftp/smb）、target（地址）、drive（盘符字母）、user/pass、autoStart（开机挂载）。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['webdav', 'ftp', 'sftp', 'smb'] },
        target: { type: 'string', description: '如 http://192.168.1.5:3923/CopyPartyShare/ 或 192.168.1.5/share' },
        drive: { type: 'string', description: '单个字母，如 Z' },
        name: { type: 'string' },
        user: { type: 'string' },
        pass: { type: 'string' },
        autoStart: { type: 'boolean', description: '程序启动时自动挂载（默认 true）' },
        enabled: { type: 'boolean', description: '是否启用（默认 true）' },
      },
      required: ['type', 'target', 'drive'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_mount',
    description: '修改盘符挂载项（地址、盘符、账号、开机挂载、启用状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        type: { type: 'string', enum: ['webdav', 'ftp', 'sftp', 'smb'] },
        target: { type: 'string' },
        drive: { type: 'string' },
        name: { type: 'string' },
        user: { type: 'string' },
        pass: { type: 'string' },
        autoStart: { type: 'boolean' },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'remove_mount',
    description: '删除盘符挂载项（会先卸载）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'set_mount_enabled',
    description: '启用或停用盘符挂载项；停用会卸载，启用会挂载。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['id', 'enabled'],
      additionalProperties: false,
    },
  },
];

function ok(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function fail(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
function textResult(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

function createMcp(service) {
  async function dispatchTool(name, args) {
    const cfg = () => service.cfg;
    const save = (next) => {
      const saved = service.saveConfig(next);
      if (service.state.running) service.restartSoon();
      return saved;
    };

    switch (name) {
      case 'get_status': {
        const st = service.getStatus();
        return {
          running: st.running,
          error: st.error,
          ports: cfg().ports,
          bindIps: cfg().bindIps,
          shares: cfg().shares.length,
          endpoints: st.endpoints,
          mounts: st.mounts,
          mountTools: st.mountTools,
          dataDir: st.dataDir,
          autostart: service.autostartProvider ? service.autostartProvider.get() : readAutostart(),
        };
      }
      case 'get_network':
        return service.listNics();
      case 'list_connections':
        return cfg().shares.map((s) => ({
          id: s.id,
          name: s.name,
          folder: s.folder,
          enabled: s.enabled,
          perms: s.perms,
          protocols: s.protocols,
          smbName: s.smbName,
          autoStart: s.autoStart,
        }));
      case 'get_connection_info': {
        const eps = service.getStatus().endpoints;
        if (!args.id) return eps;
        const share = cfg().shares.find((s) => s.id === args.id);
        if (!share) throw new Error('未找到连接：' + args.id);
        return { share: share.name, endpoints: eps.filter((e) => e.share === share.name) };
      }
      case 'add_connection': {
        if (!args.folder) throw new Error('folder 必填');
        const next = JSON.parse(JSON.stringify(cfg()));
        next.shares.push({
          id: 's' + crypto.randomBytes(4).toString('hex'),
          name: args.name || '',
          folder: String(args.folder),
          enabled: args.enabled !== false,
          perms: permString(args.permissions, 'rwmd'),
          protocols: {
            http: args.protocols ? args.protocols.http !== false : true,
            webdav: args.protocols ? args.protocols.webdav !== false : true,
            ftp: args.protocols ? args.protocols.ftp !== false : true,
            sftp: args.protocols ? args.protocols.sftp !== false : true,
            smb: !!(args.protocols && args.protocols.smb),
          },
          smbName: args.smbName || '',
          smbAnon: false,
          autoStart: args.autoStart !== false,
        });
        const saved = save(next);
        return saved.shares[saved.shares.length - 1];
      }
      case 'update_connection': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const sh = next.shares.find((s) => s.id === args.id);
        if (!sh) throw new Error('未找到连接：' + args.id);
        if (args.folder !== undefined) sh.folder = String(args.folder);
        if (args.name !== undefined) sh.name = String(args.name);
        if (args.permissions !== undefined) sh.perms = permString(args.permissions);
        if (args.protocols !== undefined) sh.protocols = { ...sh.protocols, ...args.protocols };
        if (args.smbName !== undefined) sh.smbName = String(args.smbName);
        if (args.autoStart !== undefined) sh.autoStart = !!args.autoStart;
        if (args.enabled !== undefined) sh.enabled = !!args.enabled;
        const saved = save(next);
        return saved.shares.find((s) => s.id === args.id);
      }
      case 'remove_connection': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const i = next.shares.findIndex((s) => s.id === args.id);
        if (i < 0) throw new Error('未找到连接：' + args.id);
        next.shares.splice(i, 1);
        await save(next);
        return { removed: args.id };
      }
      case 'set_connection_enabled': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const sh = next.shares.find((s) => s.id === args.id);
        if (!sh) throw new Error('未找到连接：' + args.id);
        sh.enabled = !!args.enabled;
        await save(next);
        return { id: args.id, enabled: sh.enabled };
      }
      case 'set_service_enabled': {
        if (args.enabled) return service.start().then((st) => ({ running: st.running, error: st.error }));
        return service.stop().then(() => ({ running: false }));
      }
      case 'update_settings': {
        const next = JSON.parse(JSON.stringify(cfg()));
        if (args.bindIps !== undefined) next.bindIps = args.bindIps;
        if (args.ports !== undefined) next.ports = { ...next.ports, ...args.ports };
        if (args.anonymous !== undefined) next.anonymous = !!args.anonymous;
        if (args.users !== undefined) next.users = args.users;
        if (args.mcp !== undefined && args.mcp.enabled !== undefined) next.mcp = { ...next.mcp, enabled: !!args.mcp.enabled };
        const saved = save(next);
        return { bindIps: saved.bindIps, ports: saved.ports, anonymous: saved.anonymous, users: saved.users.map((u) => u.name), mcp: { enabled: saved.mcp.enabled } };
      }
      case 'get_logs':
        return (service.logs || []).slice(-Math.min(Number(args.tail) || 50, 300));
      case 'set_autostart':
        return { autostart: service.autostartProvider ? service.autostartProvider.set(!!args.enabled) : writeAutostart(!!args.enabled) };
      case 'list_mounts':
        return service.getStatus().mounts;
      case 'create_mount': {
        if (!args.type || !args.target || !args.drive) throw new Error('type / target / drive 必填');
        const next = JSON.parse(JSON.stringify(cfg()));
        next.mounts = next.mounts || [];
        next.mounts.push({
          id: 'm' + crypto.randomBytes(4).toString('hex'),
          name: args.name || String(args.type).toUpperCase() + ' 挂载',
          type: args.type,
          target: String(args.target),
          drive: String(args.drive).toUpperCase().replace(':', ''),
          user: args.user || '',
          pass: args.pass || '',
          enabled: args.enabled !== false,
          autoStart: args.autoStart !== false,
        });
        const saved = save(next);
        return saved.mounts[saved.mounts.length - 1];
      }
      case 'update_mount': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const m = (next.mounts || []).find((x) => x.id === args.id);
        if (!m) throw new Error('未找到挂载项：' + args.id);
        for (const k of ['type', 'target', 'name', 'user', 'pass']) if (args[k] !== undefined) m[k] = args[k];
        if (args.drive !== undefined) m.drive = String(args.drive).toUpperCase().replace(':', '');
        if (args.autoStart !== undefined) m.autoStart = !!args.autoStart;
        if (args.enabled !== undefined) m.enabled = !!args.enabled;
        const saved = save(next);
        return saved.mounts.find((x) => x.id === args.id);
      }
      case 'remove_mount': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const m = (next.mounts || []).find((x) => x.id === args.id);
        if (!m) throw new Error('未找到挂载项：' + args.id);
        if (service.mounts.isMounted(m.id)) service.mounts.unmount(m).catch(() => {});
        next.mounts = next.mounts.filter((x) => x.id !== args.id);
        await save(next);
        return { removed: args.id };
      }
      case 'set_mount_enabled': {
        const next = JSON.parse(JSON.stringify(cfg()));
        const m = (next.mounts || []).find((x) => x.id === args.id);
        if (!m) throw new Error('未找到挂载项：' + args.id);
        m.enabled = !!args.enabled;
        await save(next);
        return args.enabled ? service.mountAction('mount', { id: m.id }) : service.mountAction('unmount', { id: m.id });
      }
      default:
        throw new Error('未知工具：' + name);
    }
  }

  function readAutostart() {
    try {
      const { execFileSync } = require('child_process');
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'CopyPartyPanel'], { encoding: 'utf8', windowsHide: true });
      return out.includes('CopyPartyPanel');
    } catch {
      return false;
    }
  }

  function writeAutostart(on) {
    const { execFileSync } = require('child_process');
    try {
      if (on) execFileSync('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'CopyPartyPanel', '/t', 'REG_SZ', '/d', `"${process.execPath}" --autostart`, '/f'], { windowsHide: true });
      else execFileSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'CopyPartyPanel', '/f'], { windowsHide: true });
    } catch { /* ignore */ }
    return readAutostart();
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return fail(null, -32600, 'Invalid Request');
    const { id, method, params } = msg;
    if (!method) return id === undefined ? null : fail(id, -32600, 'Invalid Request');
    try {
      switch (method) {
        case 'initialize':
          return ok(id, {
            protocolVersion: (params && params.protocolVersion) || '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'copyparty-panel', version: '2.0.0' },
          });
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return ok(id, {});
        case 'tools/list':
          return ok(id, { tools: TOOLS });
        case 'tools/call': {
          const name = params && params.name;
          const args = (params && params.arguments) || {};
          if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, '未知工具：' + name);
          const result = await dispatchTool(name, args);
          return ok(id, textResult(await result));
        }
        case 'resources/list':
          return ok(id, { resources: [] });
        case 'prompts/list':
          return ok(id, { prompts: [] });
        default:
          return id === undefined ? null : fail(id, -32601, 'Method not found: ' + method);
      }
    } catch (e) {
      if (id === undefined) return null;
      return ok(id, { content: [{ type: 'text', text: '错误：' + (e && e.message ? e.message : String(e)) }], isError: true });
    }
  }

  function authorized(req) {
    const token = cfg().mcp && cfg().mcp.token;
    if (!token) return false;
    const auth = String(req.headers.authorization || '').trim();
    let got = '';
    if (/^bearer /i.test(auth)) got = auth.slice(7).trim();
    got = got || String(req.headers['x-panel-token'] || '');
    if (!got) return false;
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function cfg() { return service.cfg; }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
  }

  async function handleHttp(req, res, pathname, rawBody) {
    if (!cfg().mcp || !cfg().mcp.enabled) return sendJson(res, 404, { error: 'MCP 未启用' });
    if (!authorized(req)) {
      return sendJson(res, 401, { error: 'MCP 令牌无效：请在 Authorization: Bearer <token> 中携带面板令牌' });
    }
    if (req.method === 'GET') {
      return sendJson(res, 200, { server: 'CopyParty 面板', version: '2.0.0', transport: 'streamable-http', endpoint: '/mcp' });
    }
    let msg;
    try {
      msg = rawBody ? JSON.parse(rawBody.toString('utf8')) : null;
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
    }
    if (Array.isArray(msg)) {
      const out = [];
      for (const m of msg) {
        const r = await handleMessage(m);
        if (r) out.push(r);
      }
      if (!out.length) { res.writeHead(202, { 'Content-Length': '0' }); return res.end(); }
      return sendJson(res, 200, out.length === 1 ? out[0] : out);
    }
    const r = await handleMessage(msg);
    if (!r) { res.writeHead(202, { 'Content-Length': '0' }); return res.end(); }
    return sendJson(res, 200, r);
  }

  function endpointList() {
    const ips = cfg().bindIps.length ? cfg().bindIps : service.listNics().map((n) => n.address);
    const port = cfg().ports.web;
    return ips.map((ip) => `http://${ip}:${port}/mcp`);
  }

  function clientConfig() {
    const url = endpointList()[0] || `http://127.0.0.1:${cfg().ports.web}/mcp`;
    const token = (cfg().mcp && cfg().mcp.token) || '';
    return {
      mcpServers: {
        'copyparty-panel': {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    };
  }

  return { TOOLS, handleHttp, authorized, endpointList, clientConfig, newToken };
}

module.exports = { createMcp, newToken, TOOLS };
