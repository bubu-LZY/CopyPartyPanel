const net = require('net');
const s = net.connect(4522, '127.0.0.1', () => {
  s.write(Buffer.from([0x53,0x53,0x48,0x2d,0x32,0x2e,0x30,0x2d,0x43,0x6f,0x70,0x79,0x50,0x61,0x72,0x74,0x79,0x5f,0x31,0x0d,0x0a]));
});
let buf = Buffer.alloc(0);
s.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  // banner ends with \r\n, then packet
  const i = buf.indexOf('\r\n');
  if (i < 0) return;
  if (buf.length < i + 2 + 5) return;
  const pktLen = buf.readUInt32BE(i + 2);
  if (buf.length < i + 2 + 4 + pktLen) return;
  const payload = buf.subarray(i + 2 + 5, i + 2 + 4 + pktLen);
  const msg = payload[0];
  let p = 17; // skip msg type + cookie
  const readStr = () => { const l = payload.readUInt32BE(p); const v = payload.subarray(p+4, p+4+l).toString(); p += 4 + l; return v; };
  if (msg === 20) {
    console.log('KEX', readStr());
    console.log('HOSTKEY', readStr());
    console.log('CIPHER_C2S', readStr());
    console.log('CIPHER_S2C', readStr());
    console.log('MAC_C2S', readStr());
    console.log('MAC_S2C', readStr());
  } else console.log('msg', msg);
  s.destroy(); process.exit(0);
});
setTimeout(()=>{console.log('timeout', buf.length); process.exit(1)}, 4000);
