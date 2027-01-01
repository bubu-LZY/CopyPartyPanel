/* CopyParty 面板 — 单页配置界面（所有设置都在同一屏，不需要来回切换目录） */
const $ = (id) => document.getElementById(id);
let status = null;
let selectedId = null;
let saveTimer = null;
let dirty = false;

function cfg() { return status.config; }
function shares() { return cfg().shares; }
function current() { return shares().find((s) => s.id === selectedId) || shares()[0]; }

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) node.append(c);
  return node;
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------
function renderSidebar() {
  const list = $('shareList');
  list.innerHTML = '';
  for (const s of shares()) {
    const active = s.id === selectedId;
    const item = el('div', { class: 'share-item' + (active ? ' active' : ''), onclick: () => { selectedId = s.id; render(); } }, [
      el('div', { class: 'n' }, [el('i', { class: s.enabled ? 'on' : '' }), el('span', { text: s.name })]),
      el('div', { class: 'p', text: s.folder || '（未选择文件夹）' }),
      el('div', { class: 't', text: protocolText(s) }),
    ]);
    list.append(item);
  }
}

function protocolText(s) {
  const p = s.protocols || {};
  const names = [];
  if (p.http) names.push('网页');
  if (p.webdav) names.push('WebDAV');
  if (p.ftp) names.push('FTP');
  if (p.sftp) names.push('SFTP');
  if (p.smb) names.push('SMB');
  return names.length ? names.join(' · ') : '未启用任何协议';
}

function renderForm() {
  const s = current();
  if (!s) return;
  $('fName').value = s.name;
  $('fFolder').value = s.folder;
  document.querySelectorAll('#permChips input').forEach((c) => { c.checked = s.perms.includes(c.value); });
  document.querySelectorAll('#protoChips input').forEach((c) => { c.checked = !!s.protocols[c.dataset.p]; });
  $('fSmbName').value = s.smbName || '';
  $('fSmbAnon').checked = !!s.smbAnon;
  $('fAutoStart').checked = s.autoStart !== false;
  $('smbFields').style.opacity = s.protocols.smb ? '1' : '0.45';
}

function renderNics() {
  const box = $('nicList');
  box.innerHTML = '';
  const chosen = cfg().bindIps || [];
  const nics = status.nics || [];
  if (!nics.length) { box.append(el('div', { class: 'empty', text: '未检测到可用网卡' })); return; }
  for (const n of nics) {
    const on = chosen.includes(n.address);
    const label = el('label', { class: 'nic' + (on ? ' on' : '') }, [
      el('input', { type: 'checkbox', checked: on ? 'checked' : undefined, onchange: (e) => toggleNic(n.address, e.target.checked) }),
      el('div', {}, [
        el('div', { class: 'name', text: n.name }),
        el('div', { class: 'ip', text: n.address + (n.cidr && n.cidr.includes('/') ? '  /' + n.cidr.split('/')[1] : '') }),
        el('div', { class: 'mac', text: n.mac && n.mac !== '00:00:00:00:00:00' ? n.mac : '' }),
      ]),
    ]);
    if (!on) label.querySelector('input').checked = false;
    box.append(label);
  }
}

function renderUsers() {
  const box = $('users');
  box.innerHTML = '';
  const users = cfg().users || [];
  if (!users.length) box.append(el('div', { class: 'empty', text: '暂无账号（匿名访问开启时可不填）' }));
  users.forEach((u, i) => {
    box.append(el('div', { class: 'user-row' }, [
      el('input', { type: 'text', placeholder: '用户名', value: u.name, oninput: (e) => { u.name = e.target.value; scheduleSave(); } }),
      el('input', { type: 'password', placeholder: '密码', value: u.pass, oninput: (e) => { u.pass = e.target.value; scheduleSave(); } }),
      el('button', { class: 'btn tiny danger', text: '删除', onclick: () => { users.splice(i, 1); renderUsers(); scheduleSave(); } }),
    ]));
  });
}

function renderMounts() {
  const box = $('mounts');
  box.innerHTML = '';
  const tools = status.mountTools || {};
  const toolsEl = $('mountTools');
  toolsEl.innerHTML = '';
  toolsEl.append(el('span', { text: `rclone ${tools.rclone ? '✓' : '✗'}  WinFsp ${tools.winfsp ? '✓' : '✗'}` }));
  if (!tools.winfsp) {
    toolsEl.append(
      el('button', {
        class: 'btn tiny',
        text: '安装 WinFsp',
        onclick: async (e) => {
          e.target.disabled = true;
          e.target.textContent = '安装中…';
          const res = await window.api.installWinFsp();
          if (!res.ok) alert(res.message);
          status = await window.api.state();
          render();
        },
      })
    );
  }
  const mounts = cfg().mounts || [];
  if (!mounts.length) {
    box.append(el('div', { class: 'empty', text: '暂无挂载' }));
    return;
  }
  for (const m of mounts) {
    const mounted = (status.mounts || []).find((x) => x.id === m.id && x.mounted);
    const row = el('div', { class: 'mount-row' }, [
      (() => {
        const sel = el('select', { onchange: (e) => { m.type = e.target.value; scheduleSave(); } }, [
          ...['webdav', 'ftp', 'sftp', 'smb'].map((t) => el('option', { value: t, text: t.toUpperCase() })),
        ]);
        sel.value = m.type;
        return sel;
      })(),
      el('input', { type: 'text', placeholder: '地址', value: m.target, oninput: (e) => { m.target = e.target.value.trim(); scheduleSave(); } }),
      el('input', { type: 'text', placeholder: '用户名', value: m.user || '', oninput: (e) => { m.user = e.target.value.trim(); scheduleSave(); } }),
      el('input', { type: 'password', placeholder: '密码', value: m.pass || '', oninput: (e) => { m.pass = e.target.value; scheduleSave(); } }),
      el('input', { type: 'text', placeholder: 'Z', value: m.drive || '', maxlength: '1', oninput: (e) => { m.drive = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); scheduleSave(); } }),
      el('label', { class: 'mount-auto' }, [
        el('input', { type: 'checkbox', checked: m.autoStart !== false ? 'checked' : undefined, onchange: (e) => { m.autoStart = e.target.checked; scheduleSave(); } }),
        el('span', { text: '开机挂载' }),
      ]),
      el('button', {
        class: 'btn tiny' + (mounted ? ' danger' : ''),
        text: mounted ? '卸载' : '挂载',
        onclick: async (e) => {
          e.target.disabled = true;
          await saveNow();
          const res = await window.api.mountAction(mounted ? 'unmount' : 'mount', { id: m.id });
          status = res.status || status;
          if (!res.ok) alert('挂载失败：' + res.message);
          render();
        },
      }),
      el('button', { class: 'btn tiny danger', text: '删除', onclick: () => { cfg().mounts = cfg().mounts.filter((x) => x.id !== m.id); render(); scheduleSave(); } }),
    ]);
    if (mounted) row.classList.add('on');
    box.append(row);
  }
}

function renderMcp() {
  const m = status.mcp || {};
  $('fMcpEnabled').checked = !!m.enabled;
  $('fMcpToken').value = m.token || '';
  const box = $('mcpEndpoints');
  box.innerHTML = '';
  for (const url of m.endpoints || []) {
    box.append(el('div', { class: 'mcp-ep' }, [el('span', { text: url }), el('button', { class: 'btn tiny', text: '复制', onclick: () => window.api.copy(url) })]));
  }
}

function renderAutostart() {
  $('fAutostart').checked = !!status.autostart;
}

function renderPorts() {
  $('pWeb').value = cfg().ports.web;
  $('pFtp').value = cfg().ports.ftp;
  $('pSftp').value = cfg().ports.sftp;
  $('fAnon').checked = cfg().anonymous !== false;
}

function renderStatus() {
  const pill = $('statusPill');
  const err = status.error;
  pill.className = 'pill' + (status.running ? ' on' : err ? ' err' : '');
  pill.querySelector('span').textContent = status.running ? '运行中' : err ? '启动失败' : '未启动';
  $('toggleBtn').textContent = status.running ? '停止服务' : '启动服务';
  $('toggleBtn').className = 'btn ' + (status.running ? 'danger' : 'primary');
  const bar = $('errorBar');
  if (err) { bar.textContent = '启动失败：' + err; bar.classList.remove('hidden'); }
  else bar.classList.add('hidden');
  $('logs').textContent = (status.logs || []).slice(-40).join('\n');
}

function renderEndpoints() {
  const box = $('endpoints');
  box.innerHTML = '';
  const s = current();
  const eps = (status.endpoints || []).filter((e) => !s || e.share === s.name);
  if (!status.running) { box.append(el('div', { class: 'empty', text: '服务未启动，暂无连接地址' })); return; }
  if (!eps.length) { box.append(el('div', { class: 'empty', text: '当前连接没有可用的访问地址' })); return; }
  for (const e of eps) {
    const btnCopy = el('button', { class: 'btn tiny', text: '复制', onclick: () => window.api.copy(e.url) });
    const btnQr = el('button', { class: 'btn tiny', text: '二维码', onclick: () => showQr(e.url) });
    const actions = [btnCopy, btnQr];
    if (e.kind === 'http' || e.kind === 'webdav') {
      actions.push(el('button', { class: 'btn tiny', text: '在窗口打开', onclick: () => window.api.openShareWindow(e.url) }));
    }
    box.append(el('div', { class: 'ep' }, [
      el('span', { class: 'tag', text: e.kind }),
      el('span', { class: 'url', text: e.url }),
      ...actions,
    ]));
  }
}

async function showQr(url) {
  const data = await window.api.qr(url);
  $('qrImg').src = data;
  $('qrText').textContent = url;
  $('qrBox').classList.remove('hidden');
}

function render() {
  if (!status) return;
  const s = current();
  if (s && s.id !== selectedId) selectedId = s.id;
  renderSidebar();
  renderForm();
  renderNics();
  renderUsers();
  renderPorts();
  renderMounts();
  renderAutostart();
  renderMcp();
  renderStatus();
  renderEndpoints();
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------
function validPorts() {
  const vals = ['pWeb', 'pFtp', 'pSftp'].map((id) => Number($(id).value));
  return vals.every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) && new Set(vals).size === 3;
}

function scheduleSave() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 450);
}

async function saveNow() {
  if (!dirty) return;
  dirty = false;
  const res = await window.api.saveConfig(cfg());
  status.config = res.config;
  if (status.running) status = res.status;
  renderStatus();
  renderEndpoints();
}

function toggleNic(ip, on) {
  const list = cfg().bindIps || [];
  const i = list.indexOf(ip);
  if (on && i < 0) list.push(ip);
  if (!on && i >= 0) list.splice(i, 1);
  cfg().bindIps = list;
  renderNics();
  scheduleSave();
}

function newShare() {
  const n = shares().length + 1;
  const s = {
    id: 's' + Math.random().toString(16).slice(2, 10),
    name: 'share' + n,
    folder: '',
    enabled: true,
    perms: 'rwmd',
    protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false },
    smbName: '',
    smbAnon: false,
  };
  shares().push(s);
  selectedId = s.id;
  render();
  scheduleSave();
}

function cloneShare() {
  const cur = current();
  if (!cur) return;
  const copy = JSON.parse(JSON.stringify(cur));
  copy.id = 's' + Math.random().toString(16).slice(2, 10);
  copy.name = cur.name + '-copy';
  shares().push(copy);
  selectedId = copy.id;
  render();
  scheduleSave();
}

function deleteShare() {
  const cur = current();
  if (!cur) return;
  if (!confirm(`删除连接「${cur.name}」？（只删除配置，不会删除文件）`)) return;
  const idx = shares().findIndex((s) => s.id === cur.id);
  shares().splice(idx, 1);
  selectedId = shares().length ? shares()[Math.max(0, idx - 1)].id : null;
  render();
  scheduleSave();
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------
$('fName').addEventListener('input', (e) => { current().name = e.target.value.trim(); renderSidebar(); scheduleSave(); });
$('fFolder').addEventListener('input', (e) => { current().folder = e.target.value.trim(); renderSidebar(); scheduleSave(); });
$('pickBtn').addEventListener('click', async () => {
  const dir = await window.api.pickFolder();
  if (dir) { current().folder = dir; $('fFolder').value = dir; renderSidebar(); scheduleSave(); }
});
$('permChips').addEventListener('change', () => {
  const s = current();
  s.perms = [...document.querySelectorAll('#permChips input:checked')].map((c) => c.value).join('') || 'r';
  renderSidebar();
  scheduleSave();
});
$('protoChips').addEventListener('change', () => {
  const s = current();
  for (const c of document.querySelectorAll('#protoChips input')) s.protocols[c.dataset.p] = c.checked;
  $('smbFields').style.opacity = s.protocols.smb ? '1' : '0.45';
  renderSidebar();
  scheduleSave();
});
$('fSmbName').addEventListener('input', (e) => { current().smbName = e.target.value.trim(); scheduleSave(); });
$('fSmbAnon').addEventListener('change', (e) => { current().smbAnon = e.target.checked; scheduleSave(); });
$('pWeb').addEventListener('input', (e) => { cfg().ports.web = Number(e.target.value) || 3923; scheduleSave(); });
$('pFtp').addEventListener('input', (e) => { cfg().ports.ftp = Number(e.target.value) || 3921; scheduleSave(); });
$('pSftp').addEventListener('input', (e) => { cfg().ports.sftp = Number(e.target.value) || 3922; scheduleSave(); });
$('fAnon').addEventListener('change', (e) => { cfg().anonymous = e.target.checked; scheduleSave(); });
$('addUserBtn').addEventListener('click', () => {
  cfg().users.push({ name: 'user' + (cfg().users.length + 1), pass: '' });
  renderUsers();
  scheduleSave();
});
$('newBtn').addEventListener('click', newShare);
$('cloneBtn').addEventListener('click', cloneShare);
$('deleteBtn').addEventListener('click', deleteShare);
$('openDataBtn').addEventListener('click', () => window.api.openDataDir());
$('fAutoStart').addEventListener('change', (e) => { current().autoStart = e.target.checked; scheduleSave(); });
$('fAutostart').addEventListener('change', async (e) => {
  const res = await window.api.setAutostart(e.target.checked);
  status.autostart = res.autostart;
  $('fAutostart').checked = !!res.autostart;
});
$('fMcpEnabled').addEventListener('change', (e) => { cfg().mcp = { ...(cfg().mcp || {}), enabled: e.target.checked }; scheduleSave(); });
$('copyTokenBtn').addEventListener('click', () => window.api.copy(status.mcp.token || ''));
$('copyMcpJsonBtn').addEventListener('click', () => window.api.copy(JSON.stringify(status.mcp.clientConfig || {}, null, 2)));
$('addMountBtn').addEventListener('click', () => {
  cfg().mounts = cfg().mounts || [];
  cfg().mounts.push({
    id: 'm' + Math.random().toString(16).slice(2, 10),
    name: '新挂载',
    type: 'webdav',
    target: '',
    user: '',
    pass: '',
    drive: '',
    enabled: true,
    autoStart: true,
  });
  renderMounts();
  scheduleSave();
});
$('toggleBtn').addEventListener('click', async () => {
  await saveNow();
  $('toggleBtn').disabled = true;
  try {
    status = status.running ? await window.api.stop() : await window.api.start();
  } finally {
    $('toggleBtn').disabled = false;
    render();
  }
});

window.api.onState((s) => {
  if (!dirty) { status = s; render(); }
});

(async function init() {
  status = await window.api.state();
  selectedId = shares().length ? shares()[0].id : null;
  render();
})();
