// Run after npm run build and python tests/package_extensions.py ../NOD-Extensions
import { pathToFileURL } from "node:url";
const { chromium } = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "playwright");
import { strict as assert } from 'node:assert';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {cp,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const server=createServer((req,res)=>{
 if(req.url.startsWith('/api/')){
  res.setHeader('content-type','application/json');
  res.end(req.url.endsWith('health')?'{"version":"0.3.5"}':req.url.endsWith('wanted')?'[]':'{}');
 } else if(req.url==='/fixture'){
   res.setHeader('content-type','text/html');res.end('<title>Fixture</title>Local test');
 } else if(req.url==='/movie.mp4'){
   res.setHeader('content-type','video/mp4');res.end('fixture');
 } else {
   const path=req.url==='/'?'index.html': req.url.slice(1);
   if(!/^(index\.html|assets\/[\w.-]+)$/.test(path)){res.writeHead(404);res.end();return}
   res.setHeader('content-type',path.endsWith('.html')?'text/html':path.endsWith('.js')?'text/javascript':'text/css');
   readFile(join('dist',path)).then(body=>res.end(body));
 }
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const port=server.address().port, base='http://127.0.0.1:'+port;
const ext=await mkdtemp(join(tmpdir(),'nod-chromium-'));
await cp('../NOD-Extensions/NOD-Chromium-0.4.0',ext,{recursive:true});
for(const f of ['popup.js','background.js','manifest.json']){
 const file=join(ext,f);await writeFile(file,(await readFile(file,'utf8')).replaceAll('127.0.0.1:45678','127.0.0.1:'+port));
}
let ctx;
try {
 ctx=await chromium.launchPersistentContext('',{channel:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
 ctx.setDefaultTimeout(10000);
 const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
 const id=worker.url().split('/')[2];
 assert.equal(id,'enlmlckoogogingogokahnidoohokhog');
 const page=await ctx.newPage();await page.goto(base+'/fixture');
 await page.evaluate(()=>fetch('/movie.mp4').then(r=>r.text()));
 const popup=await ctx.newPage();
 await popup.goto('chrome-extension://'+id+'/popup.html');
 await popup.getByText('NOD 0.3.5',{exact:true}).waitFor();
 await popup.locator('#autoIntercept').check();
 await popup.locator('#bypass').click();
 await popup.getByText(/Réactiver/).waitFor();
 const state=await worker.evaluate(()=>chrome.storage.local.get('bypassUntil'));
 assert.ok(state.bypassUntil>Date.now());
 assert.ok(await worker.evaluate(()=>Array.from(detectedMediaByTab.values()).flat().some(u=>u.endsWith('/movie.mp4'))));
 console.log('Chromium OK',id,'popup, bridge, bypass and media detection');
 const mon=await ctx.newPage();
 await mon.setViewportSize({width:390,height:360});
 await mon.addInitScript(()=>{
   localStorage.setItem('opendm-private-ids','["hidden"]');
   const tasks=['Cours de guitare.mkv','Archive.zip','Dossier privé','Terminé'].map((filename,i)=>({
    id:['abc','def','hidden','done'][i],filename,stage:i===3?'completed':'downloading_file',total_bytes:100,downloaded_bytes:i===0?68:22,speed_bps:5242880
   }));
   window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'monitor'}},invoke:async(cmd,args)=>{
    if(cmd==='list_downloads')return tasks.map(t=>({...t}));
    if(cmd==='pause_download'||cmd==='resume_download') tasks.find(t=>t.id===args.id).stage=cmd==='pause_download'?'paused':'downloading_file';
   }};
 });
 await mon.goto(base);await mon.getByText('Cours de guitare.mkv').waitFor();
 assert.equal(await mon.locator('article').count(),2);
 assert.ok(!(await mon.locator('body').innerText()).includes('privé'));
 await mon.locator('button').first().click();await mon.getByTitle('Reprendre').waitFor();
 await mon.screenshot({path:'../Suivi-NOD-035.png'});
 await mon.getByTitle('Reprendre').click();await mon.getByText('10.0 Mio/s').waitFor();
 console.log('Monitor OK: privacy, counts, speed, pause and resume');
}finally{await ctx?.close();server.close();await rm(ext,{recursive:true,force:true})}
