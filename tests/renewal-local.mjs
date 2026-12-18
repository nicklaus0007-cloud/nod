// Usage after packaging: node tests/renewal-local.mjs path/to/opendm-server.exe [path/to/playwright/index.mjs]
import { pathToFileURL } from "node:url";
const { chromium } = await import(process.argv[3] ? pathToFileURL(process.argv[3]).href : "playwright");
import {createServer} from "node:http";
import {once} from "node:events";
import {randomBytes} from "node:crypto";
import {spawn} from "node:child_process";
import assert from "node:assert/strict";
import {cp,mkdtemp,mkdir,readFile,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
const root=await mkdtemp(join(tmpdir(),"nod-renew-"));
const ext=join(root,"ext"), store=join(root,"opendm-data"),exe=join(root,"server.exe");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const video=randomBytes(1048576);
const site=createServer((req,res)=>{
 if(req.url==='/play'){res.setHeader("Content-Type","text/html");return res.end("<title>Playback</title>");}
 const bytes=req.url.includes('old')?Buffer.from('error_wrong_ip'):video;
 res.setHeader("Content-Type","video/mp4");res.setHeader("Content-Length",bytes.length);res.end(bytes);
});
const portProbe=createServer();
portProbe.listen(0,"127.0.0.1");await once(portProbe,"listening");
const port=portProbe.address().port;portProbe.close();
site.listen(0,"127.0.0.1");await once(site,"listening");
const base='http://127.0.0.1:'+site.address().port;
const bridge='http://127.0.0.1:'+port+'/api/';
const token=randomBytes(32).toString('hex');
async function api(path,body){
 const res=await fetch(bridge+path,{headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
 if(!res.ok) throw Error(path+' '+res.status);
 return res.json();
}
await cp(process.argv[2],exe);
await cp('../NOD-Extensions/NOD-Chromium-0.4.0',ext,{recursive:true});
for(const f of ['popup.js','background.js','manifest.json']){
 const file=join(ext,f);await writeFile(file,(await readFile(file,'utf8')).replaceAll('127.0.0.1:45678','127.0.0.1:'+port));
}
await mkdir(store);
await writeFile(join(root,"portable.txt"),"");
await writeFile(join(store,'config.json'),JSON.stringify({download_dir:root,temp_dir:join(store,'parts'),default_segments:8,max_concurrent_downloads:2,bridge_port:port,overlay_position:'top-right',overlay_remember_position:true,intercept_extensions:[]}));
const server=spawn(exe,[],{cwd:root,env:{...process.env,NOD_CONTROL_TOKEN:token},windowsHide:true,stdio:'ignore'});
let ctx;
try{
 for(let i=0;i<45;i++){if(server.exitCode!==null)throw Error('server exit '+server.exitCode);if(await api("health").catch(()=>null))break;await sleep(1000)}
 assert.equal((await api("config")).download_dir,root);
 const task=await api("downloads",{url:base+'/film.mp4?token=old',filename:'film.mp4',page_url:base+'/play'});
 async function waitStage(stage){
  for(let i=0;i<80;i++){const t=(await api('downloads')).find(t=>t.id===task.id);if(t.stage===stage)return t;await sleep(250)}
  throw Error('Stage not reached '+stage)
 }
 assert.equal((await waitStage('failed')).needs_refresh,true);
 ctx=await chromium.launchPersistentContext('',{channel:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
 if (!ctx.serviceWorkers().length) await ctx.waitForEvent('serviceworker',{timeout:15000});
 const page=await ctx.newPage();await page.goto(base+'/play');
 await page.evaluate(async()=>{for(const u of ['/ad.mp4','/film.mp4?token=fresh'])await (await fetch(u)).arrayBuffer()});
 const t=await waitStage('completed');
 assert.deepEqual(await readFile(t.output_path),video);
 assert.equal(t.url,base+'/film.mp4?token=fresh');
 console.log('OK: real NOD + Chromium, expired link, ad ignored, automatic refresh, 1 MiB byte-exact');
}finally{await ctx?.close();server.kill();site.close();await sleep(700);await rm(root,{recursive:true,force:true,maxRetries:3})}
