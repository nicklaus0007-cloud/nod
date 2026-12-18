import assert from "node:assert/strict";

const event = () => ({ addListener(handler) { this.fire = handler; } });
const actions = [];
const page = "https://example.test/film";
globalThis.browser = {
  runtime: { getURL: name => "moz-extension://nod/" + name, onInstalled: event(), onMessage: event() },
  tabs: { onRemoved: event(), get: async () => ({ url: page }) },
  contextMenus: { onClicked: event() },
  webRequest: { onBeforeRequest: event(), onHeadersReceived: event() },
  storage: { local: { get: async () => ({ autoIntercept: true }) } },
  downloads: { onCreated: event(), cancel: () => actions.push("cancel"), erase: () => actions.push("erase") },
};
let wanted = [];
let ok = false;
globalThis.fetch = async (url, opts) => {
  if (url.endsWith("/wanted")) return {ok: true, json: () => wanted};
  if (opts?.method === "POST") {
    actions.push([url.split("/").pop(), JSON.parse(opts.body).url]);
    return {ok, status: ok ? 200 : 503, json: () => ({})};
  }
  return {ok: true, json: () => ({})};
};
await import("../extension/background.js");
const item = {id: 1, url: page + ".zip"};
await browser.downloads.onCreated.fire(item);
assert.deepEqual(actions.splice(0), [["prompt", item.url]]);
ok = true;
await browser.downloads.onCreated.fire(item);
assert.deepEqual(actions.splice(0), [["prompt", item.url], "cancel", "erase"]);
const normalGet = browser.storage.local.get;
browser.storage.local.get = async () => ({autoIntercept:true, excludedHosts:["example.test"]});
await browser.downloads.onCreated.fire(item);
await browser.downloads.onCreated.fire({...item,url:"https://cdn.test/movie.zip",referrer:page});
assert.deepEqual(actions, []);
await browser.downloads.onCreated.fire({...item,url:"https://notexample.test/movie.zip"});
assert.equal(actions.splice(0).length,3);
browser.storage.local.get = async () => ({autoIntercept:true,bypassUntil:Date.now()+10000});
await browser.downloads.onCreated.fire(item);
assert.deepEqual(actions, []);
browser.storage.local.get = normalGet;
const pause = () => new Promise(resolve => setTimeout(resolve, 950));
const nav = () => browser.webRequest.onBeforeRequest.fire({tabId: 1, type: "main_frame"});
const media = (url, statusCode = 200, value = "application/vnd.apple.mpegurl") =>
  browser.webRequest.onHeadersReceived.fire({tabId: 1, url, statusCode,
    responseHeaders: [{name:"Content-Type", value}]});
const popup = (type, options = {}) => new Promise(resolve => {
  browser.runtime.onMessage.fire({type, tabId:1, ...options},
    {url: browser.runtime.getURL("popup.html")}, resolve);
});
const path = page + ".m3u8";
wanted = [{id:"episode",url:path,page_url:page,requires_choice:true}];
media(path+"?token=rotated");
await pause();
assert.deepEqual(actions, []);
assert.equal((await popup("RENEW_SELECTED",{id:"episode",url:path+"?token=rotated"})).ok,true);
assert.deepEqual(actions.splice(0), [["refresh",path+"?token=rotated"]]);
nav();
const fresh = path + "?token=new";
wanted = [{id:"test",url:path,page_url:page}];
nav();
media("https://example.test/advert.m3u8");
media("https://other.test/film.m3u8");
media(fresh, 403);
media(fresh, 200, "text/html");
browser.webRequest.onBeforeRequest.fire({tabId:1, url:fresh, type:"media"});
await pause();
assert.deepEqual(actions, []);
media(fresh);
nav();
await pause();
assert.deepEqual(actions, []);
const first = path + "?episode=1";
const second = path + "?episode=2";
media(first);
media(second);
await pause();
assert.deepEqual(actions, []);
const {groups} = await popup("RENEW_CHOICES");
assert.deepEqual(groups[0].items.map(i=>i.url),[first,second]);
assert.equal((await popup("RENEW_SELECTED",{id:"test",url:fresh})).ok,false);
assert.equal((await popup("RENEW_SELECTED",{id:"test",url:second})).ok,true);
assert.deepEqual(actions.splice(0), [["refresh", second]]);
nav();
assert.equal((await popup("RENEW_SELECTED",{id:"test",url:second})).ok,false);
wanted = [{id:"a",url:path,page_url:page},{id:"b",url:path,page_url:page}];
media(fresh);
await pause();
assert.deepEqual(actions, []);
nav();
wanted = [{id:"a",url:path,page_url:page+"?other",referrer:page}];
media(fresh);
await pause();
assert.deepEqual(actions, []);
nav();
wanted = [{id:"a",url:path,page_url:page}];
media(first);
await pause();
assert.deepEqual(actions, []);
nav();
ok = false;
media(fresh);
await pause();
ok = true;
nav();
media(fresh,206);
await pause();
nav();
media(fresh);
await pause();
assert.deepEqual(actions,[["refresh",fresh],["refresh",fresh]]);
console.log("OK — interception, validation HTTP, navigation, ambiguïté, choix et reprise");
