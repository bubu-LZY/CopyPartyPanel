const fs=require('fs'),path=require('path'),os=require('os');
const root=path.join(os.tmpdir(),'cppnext-timing'); fs.rmSync(root,{recursive:true,force:true});
fs.mkdirSync(path.join(root,'share'),{recursive:true}); fs.writeFileSync(path.join(root,'share','a.txt'),'x');
process.env.CPP_DATA=root;
fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({bindIps:['127.0.0.1'],ports:{web:4723,ftp:4721,sftp:4722},anonymous:true,users:[],shares:[{id:'a',name:'s',folder:path.join(root,'share'),enabled:true,perms:'rwmd',protocols:{http:true,webdav:true,ftp:true,sftp:true,smb:false}}]}));
const {Service}=require('../src/manager');
(async()=>{
  const s=new Service({onChange:()=>{}});
  const t0=Date.now(); const st=await s.start(); const t1=Date.now();
  console.log('start ms:', t1-t0, 'running:', st.running, 'err:', st.error);
  const t2=Date.now(); await s.stop(); console.log('stop ms:', Date.now()-t2);
  process.exit(0);
})();
