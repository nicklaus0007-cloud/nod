// Usage from sources: node tests/firefox-local.mjs [path to web-ext/index.js]
import {cp, mkdtemp, readFile, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {pathToFileURL} from "node:url";
import {once} from "node:events";
import assert from "node:assert/strict";
const {cmd} = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "web-ext");
const host = "127.0.0.1";
const seen = [];
const requests = [];
let ready = false;
const site = createServer((req, res) => {
  if (req.url === "/play") {
    res.setHeader("Content-Type","text/html");
    return res.end('<script>async function play(){if(await (await fetch("/ready")).text()!=="yes")return setTimeout(play,300); for(const name of ["ad.mp4","film.mp4?token=old","series.mp4?episode=1","series.mp4?episode=2","film.mp4?token=fresh"])await fetch("/"+name)}play()</script>');
  }
  if (req.url === "/ready") return res.end(ready ? "yes":"no");
  requests.push(req.url);
  res.setHeader("Content-Type","video/mp4");
  if (req.url.endsWith("old")) res.statusCode = 403;
  res.end("synthetic");
});
const bridge = createServer(async (req,res) => {
  if (req.headers.origin?.startsWith("moz-extension://")) {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.setHeader("Access-Control-Allow-Headers","content-type");
    res.setHeader("Access-Control-Allow-Methods","GET,POST");
  }
  if (req.method === "OPTIONS") return res.end();
  res.setHeader("Content-Type","application/json");
  if (req.url === "/api/refresh/wanted") {
    return res.end(JSON.stringify(["film","series"].map(id => ({
      id, page_url: base + "/play", url: base + "/" + id + ".mp4"
    }))));
  }
  if (req.url.endsWith("/refresh")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push([req.url, JSON.parse(body).url]);
  }
  res.end("{}");
});
site.listen(0,host);
await once(site,"listening");
const base = "http://" + host + ":" + site.address().port;
const sourceDir = await mkdtemp(join(tmpdir(),"nod-test-"));
let runner;
try {
  bridge.listen(0,host);
  await once(bridge,"listening");
  await cp("extension",sourceDir,{recursive:true});
  for (const name of ["background.js","popup.js","manifest.json"]) {
    const path = join(sourceDir,name);
    await writeFile(path,(await readFile(path,"utf8")).replaceAll("127.0.0.1:45678",host + ":" + bridge.address().port));
  }
  runner = await cmd.run({sourceDir,artifactsDir:"web-ext-artifacts",
    target:["firefox-desktop"], noInput:true,noReload:true,args:["-headless"],
    startUrl:[base + "/play"]}, {shouldExit:false});
  ready = true;
  for (let i=0;i<50 && !seen.length;i++) await new Promise(resolve=>setTimeout(resolve,300));
  await new Promise(resolve=>setTimeout(resolve,1500));
  console.log("Fixtures:",requests);
  assert.deepEqual(seen, [["/api/downloads/film/refresh",base + "/film.mp4?token=fresh"]]);
  console.log("OK Firefox: fresh link only, no ambiguous episode, ad or 403");
} finally {
  await runner?.exit();
  site.closeAllConnections();
  bridge.closeAllConnections();
  site.close();
  bridge.close();
  if (sourceDir.startsWith(join(tmpdir(),"nod-test-"))) await rm(sourceDir,{recursive:true});
}
// The web-ext debugger can leave a socket open after the temporary Firefox exits.
setTimeout(() => process.exit(0), 2000).unref();
