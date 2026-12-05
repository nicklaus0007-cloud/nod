// OpenDM : bloque les pubs et repère les vidéos chargées par les pages (moteur Firefox)
let adblock = true;
const AD_HOSTS = new Set([
  "doubleclick.net","googlesyndication.com","googleadservices.com","adservice.google.com",
  "google-analytics.com","googletagmanager.com","googletagservices.com","adnxs.com","taboola.com",
  "outbrain.com","popads.net","popcash.net","propellerads.com","propellerclick.com","exoclick.com",
  "exosrv.com","juicyads.com","trafficjunky.net","trafficjunky.com","adsterra.com","adsterratech.com",
  "hilltopads.net","onclickads.net","onclkds.com","adcash.com","mgid.com","criteo.com","criteo.net",
  "amazon-adsystem.com","moatads.com","scorecardresearch.com","zedo.com","revcontent.com","a-ads.com",
  "clickadu.com","realsrv.com","tsyndicate.com","magsrv.com","ad-maven.com","pubmatic.com",
  "rubiconproject.com","openx.net","adform.net","smartadserver.com","yieldmo.com","media.net",
  "bidswitch.net","casalemedia.com","2mdn.net","adsrvr.org","quantserve.com","hotjar.com",
  "pushame.com","pushnest.com","richpush.co","evadav.com","galaksion.com","admaven.com",
  "trafficstars.com","tsyndicate.net","twinrdsrv.com","adspyglass.com","ero-advertising.com",
  "plugrush.com","adxpansion.com","popmyads.com","clickaine.com","adtng.com","tjnk.com","imasdk.googleapis.com"
]);
function isAdHost(h) {
  h = (h || "").toLowerCase();
  while (h.includes(".")) {
    if (AD_HOSTS.has(h)) return true;
    const i = h.indexOf(".");
    if (h.indexOf(".", i + 1) < 0) return false;
    h = h.substring(i + 1);
  }
  return false;
}
const MEDIA_RE = /\.(mp4|m4v|webm|mkv|mov|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac|wav|3gp)(\?|$|#)/i;
const SEG_RE = /(seg|segment|frag|chunk|init)[-_]?\d*\.(ts|m4s|mp4)/i;
const AD_MEDIA_RE = /(\/ads?\/|[\/_.-]ads?[\/_.-]|advert|preroll|pre-roll|midroll|vast|vpaid|creative|banner|sponsor|trafficjunky|adtng|tjnk|adserv|adsrv|\/promo|commercial)/i;

browser.webRequest.onBeforeRequest.addListener((d) => {
  try {
    if (adblock && d.type !== "main_frame" && isAdHost(new URL(d.url).hostname)) return { cancel: true };
  } catch (e) {}
  return {};
}, { urls: ["<all_urls>"] }, ["blocking"]);

browser.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0) return;
  const path = d.url.split("?")[0];
  let ct = "";
  for (const h of (d.responseHeaders || [])) if (h.name.toLowerCase() === "content-type") ct = (h.value || "").toLowerCase();
  const media = MEDIA_RE.test(d.url) || ct.startsWith("video/") || ct.startsWith("audio/") ||
    ct.includes("mpegurl") || ct.includes("dash+xml");
  if (!media || ct.includes("mp2t") || ct.includes("iso.segment") || SEG_RE.test(path) ||
      AD_MEDIA_RE.test(path) || d.url.includes("googlevideo.com")) return;
  browser.tabs.sendMessage(d.tabId, { type: "media", url: d.url }, { frameId: 0 }).catch(() => {});
}, { urls: ["<all_urls>"] }, ["responseHeaders"]);

browser.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "config") { adblock = !!msg.adblock; return; }
  if (msg.type === "cookies") {
    return Promise.all((msg.urls || []).map((u) =>
      browser.cookies.getAll({ url: u }).then((cs) => {
        try { return new URL(u).hostname + "\t" + cs.map((c) => c.name + "=" + c.value).join("; "); }
        catch (e) { return ""; }
      }).catch(() => "")
    )).then((lines) => lines.filter((l) => l && !l.endsWith("\t")).join("\n"));
  }
});
