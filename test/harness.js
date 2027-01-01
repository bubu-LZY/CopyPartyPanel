'use strict';
// Headless smoke-test harness: starts the embedded servers on loopback with a temp data dir.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Service } = require('../src/manager');

const root = path.join(os.tmpdir(), 'cppnext-test');
const shareDir = path.join(root, 'share');
const share2 = path.join(root, 'docs');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(shareDir, { recursive: true });
fs.mkdirSync(share2, { recursive: true });
fs.writeFileSync(path.join(shareDir, 'hello.txt'), 'hello copyparty next\n');
fs.writeFileSync(path.join(shareDir, '中文 文件.txt'), 'unicode name\n');
fs.mkdirSync(path.join(shareDir, 'sub'));
fs.writeFileSync(path.join(shareDir, 'sub', 'nested.txt'), 'nested\n');
fs.writeFileSync(path.join(share2, 'doc.md'), '# doc\n');

process.env.CPP_DATA = path.join(root, 'data');
fs.mkdirSync(process.env.CPP_DATA, { recursive: true });
fs.writeFileSync(
  path.join(process.env.CPP_DATA, 'config.json'),
  JSON.stringify({
    bindIps: ['127.0.0.1'],
    ports: { web: 4523, ftp: 4521, sftp: 4522 },
    anonymous: false,
    users: [{ name: 'tester', pass: 'test-pass-123' }],
    shares: [
      { id: 'a', name: 'share', folder: shareDir, enabled: true, perms: 'rwmd', protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false } },
      { id: 'b', name: 'docs', folder: share2, enabled: true, perms: 'r', protocols: { http: true, webdav: true, ftp: true, sftp: true, smb: false } },
    ],
  })
);

const svc = new Service({ onChange: () => {} });
svc.start().then((st) => {
  console.log(JSON.stringify({ running: st.running, error: st.error, endpoints: st.endpoints.slice(0, 3) }, null, 1));
  setTimeout(() => { svc.stop().then(() => process.exit(0)); }, 600000);
});
