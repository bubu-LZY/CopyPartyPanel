const { Client } = require('ssh2');
const c = new Client();
c.on('ready', () => {
  console.log('READY');
  c.sftp((err, sftp) => {
    if (err) { console.log('sftp err', err.message); process.exit(1); }
    sftp.readdir('/share', (e, list) => {
      console.log('readdir err=', e && e.message, 'items=', (list||[]).map(x=>x.filename));
      sftp.readFile('/share/hello.txt', (e2, data) => {
        console.log('read err=', e2 && e2.message, 'data=', data && data.toString());
        c.end();
      });
    });
  });
});
c.on('error', (e) => console.log('CLIENT ERROR', e.message, e.level));
c.connect({ host: '127.0.0.1', port: 4522, username: 'tester', password: 'test-pass-123' });
setTimeout(()=>{console.log('timeout');process.exit(1)}, 8000);
