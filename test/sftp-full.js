const { Client } = require('ssh2');
const c = new Client();
const done = (m) => { console.log(m); c.end(); process.exit(0); };
c.on('ready', () => c.sftp((err, sftp) => {
  if (err) return done('ERR sftp ' + err.message);
  const steps = [
    (n) => sftp.mkdir('/share/sftpdir', n),
    (n) => sftp.writeFile('/share/sftpdir/w.txt', 'written via sftp', n),
    (n) => sftp.readFile('/share/sftpdir/w.txt', (e, d) => { console.log('read:', e ? e.message : d.toString()); n(e); }),
    (n) => sftp.rename('/share/sftpdir/w.txt', '/share/sftpdir/r.txt', n),
    (n) => sftp.readdir('/share/sftpdir', (e, l) => { console.log('ls:', (l||[]).map(x=>x.filename)); n(e); }),
    (n) => sftp.unlink('/share/sftpdir/r.txt', n),
    (n) => sftp.rmdir('/share/sftpdir', n),
  ];
  let i = 0;
  const next = (e) => { if (e) { console.log('STEP FAIL', i, e.message); return done('fail'); } if (i >= steps.length) return done('ALL_OK'); steps[i++](next); };
  next();
}));
c.on('error', (e) => done('CONN ERR ' + e.message));
c.connect({ host: '127.0.0.1', port: 4522, username: 'tester', password: 'test-pass-123' });
setTimeout(() => done('TIMEOUT'), 8000);
