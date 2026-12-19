// Ouvre le menu du bouton flottant dans un Firefox temporaire et vérifie qu'il liste des formats.
// Usage : node tests/firefox-menu.mjs <web-ext/index.js> <dossier extension> [adresses en plus]
// NOD doit être ouvert (port 45678) : seules des analyses sont demandées, aucun téléchargement.
import {cp,mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os"; import {join} from "node:path";
import {createServer} from "node:http"; import {pathToFileURL} from "node:url"; import {once} from "node:events";
const [,,webext,src,...extra]=process.argv;
const {cmd}=await import(pathToFileURL(webext).href);
const reports=new Map();
const HLS="https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8";
const site=createServer((req,res)=>{
  const path=new URL(req.url,"http://x").pathname;
  if(path==="/result"){let b="";req.on("data",d=>b+=d).on("end",()=>{const r=JSON.parse(b);reports.set(r.page,r);res.end();});return;}
  if(path==="/v.mp4"){res.setHeader("Content-Type","video/mp4");res.end(Buffer.alloc(2000));return;}
  res.setHeader("Content-Type","text/html; charset=utf-8");
  if(path==="/csp")res.setHeader("Content-Security-Policy","require-trusted-types-for 'script'");
  const size='style="width:800px;height:450px"';
  if(path==="/cadre")res.end('<title>Parent</title><iframe src="/fichier?cadre=1" width=900 height=500></iframe>');
  else if(path==="/hls")res.end(`<title>Film test</title><video ${size}></video><script>fetch("${HLS}")</script>`);
  else res.end(`<title>Film test</title><video ${size} src="/v.mp4?token=a&episode=2" controls></video>`);
});
site.listen(0,"127.0.0.1");await once(site,"listening");
const base="http://127.0.0.1:"+site.address().port;
const dir=await mkdtemp(join(tmpdir(),"nod-menu-"));
const hook=`
;(()=>{const api=globalThis.browser??globalThis.chrome;const wait=setInterval(()=>{
  const s=document.getElementById("opendm-floating-host")?.shadowRoot;
  if(s?.querySelector(".opendm-wrap")?.style.display!=="block")return;
  clearInterval(wait);const menu=s.getElementById("opendm-menu");const start=Date.now();
  s.getElementById("opendm-main-btn").click();
  const poll=setInterval(()=>{const items=[...menu.children].map(c=>c.textContent);
    const ready=items.length&&Date.now()-start>1500&&!items.some(t=>t.includes("analyse des"));
    if(!ready&&Date.now()-start<30000)return;clearInterval(poll);
    api.runtime.sendMessage({type:"__TEST",report:{page:location.href,items,height:menu.offsetHeight}});},200);
},200);})();`;
let runner,ok=false;
try{
  await cp(src,dir,{recursive:true,filter:p=>!p.includes("META-INF")});
  await writeFile(join(dir,"content.js"),await readFile(join(dir,"content.js"),"utf8")+hook);
  await writeFile(join(dir,"background.js"),await readFile(join(dir,"background.js"),"utf8")+`
;ext.runtime.onMessage.addListener(m=>{if(m.type==="__TEST")fetch("${base}/result",{method:"POST",body:JSON.stringify(m.report)});});`);
  const urls=[base+"/fichier",base+"/csp",base+"/cadre",base+"/hls",...extra];
  const expected=urls.map(u=>u.replace("/cadre","/fichier?cadre=1"));
  runner=await cmd.run({sourceDir:dir,artifactsDir:dir,target:["firefox-desktop"],noInput:true,noReload:true,args:["-headless"],startUrl:urls},{shouldExit:false});
  const find=u=>[...reports.values()].find(r=>r.page===u||(extra.includes(u)&&r.page.startsWith(u)));
  const end=Date.now()+90000;
  while(Date.now()<end&&!expected.every(find))await new Promise(r=>setTimeout(r,200));
  ok=true;
  for(const u of expected){const r=find(u);const good=Boolean(r?.items.length&&!r.items.every(t=>/^(🎬|Lancez)/u.test(t)));
    ok&&=good;console.log(good?"OK   ":"ÉCHEC",u,r?r.items:"aucune réponse");}
}finally{await runner?.exit();site.closeAllConnections();site.close();await rm(dir,{recursive:true,force:true}).catch(()=>{});}
process.exit(ok?0:1);
