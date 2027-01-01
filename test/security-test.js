'use strict';
// 安全与稳定性回归测试：鉴权、junction 逃逸、协议开关、DASL、迁移、密码打码、启停
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const assert = require('assert');
const { Service, normalizeConfig } = require('../src/manager');

const root = path.join(os.tmpdir(), 'cppnext-sec-' + Date.now());
process.env.CPP_DATA = root;
const shareA = path.join(root, 'shareA');
const outside = path.join(root, 'outside');
fs.mkdirSync(shareA, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(shareA, 'hello.txt'), 'HELLO');
fs.writeFileSync(path.join(outside, 'outside-secret.txt'), 'OUTSIDE SECRET');
fs.mkdirSync(path.join(shareA, 'sub'), { recursive: true });
fs.writeFileSync(path.join(shareA, 'sub', 'nested.txt'), 'NESTED');

function cfg(extra = {}) {
  return normalizeConfig({
    bindIps: ['127.0.0.1'],
    ports: { web: 4923, ftp: 4921, sftp: 4922 },
    anonymous: false,
    users: [{ name: 'tester', pass: 'test-pass-123' }],
    shares: [{
      id: 'a', name: 'shareA', folder: shareA, enabled: true, perms: 'rwmd',
      protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false },
    }],
    ...extra,
  });
}

const AUTH = 'Basic ' + Buffer.from('tester:test-pass-123').toString('base64');

async function req(url, opts = {}, auth = AUTH) {
  const h = { Connection: 'close', ...(opts.headers || {}) };
  if (auth) h.Authorization = auth;
  const r = await fetch(url, { ...opts, headers: h });
  return { status: r.status, text: await r.text(), headers: r.headers };
}

async function main() {
  const s = new Service({ onChange: () => {} });
  s.saveConfig(cfg());
  await s.start();
  const base = 'http://127.0.0.1:4923';

  // 1. 认证 fail-closed
  let r = await req(base + '/shareA/hello.txt', {}, null);
  assert.strictEqual(r.status, 401, 'no auth must be 401');
  r = await req(base + '/shareA/hello.txt', {}, 'Basic ' + Buffer.from('tester:wrong').toString('base64'));
  assert.strictEqual(r.status, 401, 'wrong password must be 401');
  console.log('PASS auth-fail-closed');

  // 2. 空密码账号被拒绝（normalizeConfig 过滤）
  const nc = normalizeConfig({ anonymous: false, users: [{ name: 'empty', pass: '' }], shares: [] });
  assert.strictEqual(nc.users.length, 0, 'empty password user must be rejected');
  console.log('PASS reject-empty-password');

  // 3. WebDAV 基本方法与 DASL SEARCH
  r = await req(base + '/shareA/', { method: 'PROPFIND', headers: { Depth: '1' } });
  assert.strictEqual(r.status, 207);
  assert(r.text.includes('hello.txt'));
  r = await req(base + '/', {
    method: 'SEARCH',
    headers: { 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><D:searchrequest xmlns:D="DAV:"><D:basicsearch><D:select><D:allprop/></D:select><D:where><D:contains>nested</D:contains></D:where></D:basicsearch></D:searchrequest>',
  });
  assert.strictEqual(r.status, 207);
  assert(r.text.includes('/shareA/sub/nested.txt'), 'DASL search must find nested.txt');
  r = await req(base + '/shareA/hello.txt', { method: 'LOCK', body: '<D:lockinfo xmlns:D="DAV:"/>' });
  assert.strictEqual(r.status, 200);
  const lockToken = /Lock-Token/i.test(Object.keys(Object.fromEntries(r.headers.entries())).join(',')) ? r.headers.get('lock-token') : null;
  assert(lockToken, 'LOCK must return Lock-Token');
  r = await req(base + '/shareA/hello.txt', { method: 'UNLOCK', headers: { 'Lock-Token': lockToken } });
  assert.strictEqual(r.status, 204);
  console.log('PASS webdav-propfind-search-lock');

  // 4. junction 逃逸阻断
  const link = path.join(shareA, 'link');
  try { await fsp.symlink(outside, link, 'junction'); } catch (e) { console.log('junction create skipped:', e.message); }
  if (fs.existsSync(link)) {
    r = await req(base + '/shareA/link/outside-secret.txt');
    assert.notStrictEqual(r.status, 200, 'HTTP must not follow junction outside share');
    assert(!r.text.includes('OUTSIDE SECRET'));
    r = await req(base + '/shareA/link/evil.txt', { method: 'PUT', body: 'EVIL' });
    assert.notStrictEqual(r.status, 201, 'PUT must not follow junction outside share');
    assert(!fs.existsSync(path.join(outside, 'evil.txt')));
    console.log('PASS junction-escape-blocked');
  }

  // 5. 协议开关
  s.saveConfig(cfg({ shares: [{ ...cfg().shares[0], protocols: { http: false, webdav: true, ftp: true, sftp: true, smb: false } }] }));
  await s.restartPromise || (await s.stop(), await s.start());
  r = await req(base + '/shareA/hello.txt');
  assert.strictEqual(r.status, 403, 'http disabled must return 403');
  r = await req(base + '/shareA/', { method: 'PROPFIND', headers: { Depth: '0' } });
  assert.strictEqual(r.status, 207, 'webdav still enabled');
  console.log('PASS protocol-switches');

  // 6. 密码打码
  const st = s.getStatus();
  assert.strictEqual(st.config.users[0].pass, '******');
  assert(!JSON.stringify(st).includes('test-pass-123'));
  console.log('PASS password-masking');

  // 7. 1.x 迁移字段 permissions
  const legacyDir = path.join(os.tmpdir(), 'cppnext-legacy-' + Date.now());
  const oldAppData = process.env.APPDATA;
  process.env.APPDATA = legacyDir;
  const cpDir = path.join(legacyDir, 'CopyPartyPanel');
  fs.mkdirSync(cpDir, { recursive: true });
  fs.writeFileSync(path.join(cpDir, 'config.json'), JSON.stringify({
    password: 'oldpass', ports: { web: 3923, ftp: 3921 },
    protocols: { http: true, webdav: true, ftp: true, smb: false },
    shares: [{ folder: 'D:\\', enabled: true, permissions: ['r'], smb_name: 'CopyParty-D' }],
  }));
  const legacy = s.migrateLegacyConfig();
  process.env.APPDATA = oldAppData;
  assert(legacy, 'migration must return config');
  assert.strictEqual(legacy.shares[0].perms, 'r', 'migration must read permissions, not default rwmd');
  assert.strictEqual(legacy.anonymous, false);
  assert.strictEqual(legacy.users.length, 1);
  console.log('PASS legacy-migration-permissions');

  // 8. 反复启停稳定性
  for (let i = 0; i < 3; i++) {
    await s.stop();
    await s.start();
  }
  assert.strictEqual(s.state.running, true);
  await s.stop();
  console.log('PASS restart-stability');
}

main().then(() => { console.log('ALL_SECURITY_TESTS_OK'); process.exit(0); })
  .catch((e) => { console.error('TEST_FAIL', e); try { console.error('LOGS', require('./../src/manager').dataDir()); } catch {} process.exit(1); });
