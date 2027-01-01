const fs=require('fs'),path=require('path'),os=require('os');
const root=path.join(os.tmpdir(),'cppnext-mount'); fs.rmSync(root,{recursive:true,force:true});
fs.mkdirSync(path.join(root,'share'),{recursive:true});
fs.writeFileSync(path.join(root,'share','hello.txt'),'mounted file content\n');
process.env.CPP_DATA=root;
fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({
  bindIps:['127.0.0.1'],ports:{web:4623,ftp:4621,sftp:4622},anonymous:true,users:[],
  shares:[{id:'s1',name:'CopyPartyShare',folder:path.join(root,'share'),enabled:true,perms:'rwmd',autoStart:true,protocols:{http:true,webdav:true,ftp:true,sftp:true,smb:false}}],
  mounts:[{id:'m1',name:'local-dav',type:'webdav',target:'http://127.0.0.1:4623/CopyPartyShare/',user:'',pass:'',drive:'W',enabled:true,autoStart:false}]
}));
const {Service}=require('../src/manager');
(async()=>{
  const s=new Service({onChange:()=>{}});
  await s.start();
  console.log('service running', s.getStatus().running);
  const res=await s.mountAction('mount',{id:'m1'});
  console.log('mount:', JSON.stringify(res));
  try {
    const names = await fs.promises.readdir('W:/');
    console.log('W:/ =', names);
    console.log('file =', (await fs.promises.readFile('W:/hello.txt','utf8')).trim());
    await fs.promises.writeFile('W:/from-mount.txt', 'written through mount');
    console.log('write ok, server sees:', fs.existsSync(path.join(root,'share','from-mount.txt')));
  } catch(e){ console.log('read W: failed', e.message); }
  const un=await s.mountAction('unmount',{id:'m1'});
  console.log('unmount:', JSON.stringify(un));
  await new Promise((r) => setTimeout(r, 800));
  console.log('W: exists after unmount?', fs.existsSync('W:/'));
  await s.stop();
  process.exit(0);
})();
