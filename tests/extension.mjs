import assert from "node:assert/strict";

const event = () => ({ addListener(handler) { this.fire = handler; } });
const actions = [];
const page = "https://example.test/film";
globalThis.browser = {
  runtime: { onInstalled: event(), onMessage: event() },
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
async function media(url, type = "media") {
  browser.webRequest.onBeforeRequest.fire({tabId: 1, url, type});
  await new Promise(resolve => setImmediate(resolve));
}
await media(page + ".mp4");
wanted = [{id: "test", url: page + ".m3u8?old", page_url: page}];
await media(page, "main_frame");
await media(page + ".mp4");
assert.equal(actions.length, 0);
ok = false;
await media("https://example.test/advert.m3u8");
await media("https://other.test/film.m3u8");
assert.equal(actions.length, 0);
await media(page + ".m3u8?first");
ok = true;
await media(page + ".m3u8?second");
await media(page + ".m3u8?duplicate");
assert.deepEqual(actions, [["refresh", page + ".m3u8?first"], ["refresh", page + ".m3u8?second"]]);
console.log("OK — interception et rafraîchissement simulés");
