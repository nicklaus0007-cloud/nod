// OpenDM : analyse la page (lecteur vidéo, sources) et dialogue avec l'appli
let port = null;
function connect() {
  try {
    port = browser.runtime.connectNative("opendm");
    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(() => { port = null; });
  } catch (e) { port = null; }
}
function detect() {
  const r = { type: "info", href: location.href, title: document.title || "", vid: "", srcs: [], playing: false, ua: navigator.userAgent };
  try {
    const p = document.getElementById("movie_player");
    const w = p && (p.wrappedJSObject || p);
    if (w && w.getVideoData) { const d = w.getVideoData(); if (d && d.video_id) { r.vid = String(d.video_id); if (d.title) r.title = String(d.title); } }
  } catch (e) {}
  try {
    if (!r.vid) { const m = location.href.match(/[?&]v=([\w-]{11})|shorts\/([\w-]{11})/); if (m) r.vid = m[1] || m[2]; }
  } catch (e) {}
  try {
    const vs = document.querySelectorAll("video,audio,video source,audio source");
    for (const e of vs) {
      const s = e.currentSrc || e.src;
      const d = (e.duration > 0 && isFinite(e.duration)) ? e.duration : 0;
      if (s && s.indexOf("http") === 0 && !(d > 0 && d < 45)) r.srcs.push(s);
      if ((e.tagName === "VIDEO" || e.tagName === "AUDIO") && !e.paused && e.currentTime > 0 && !(d > 0 && d < 45)) r.playing = true;
    }
  } catch (e) {}
  try {
    for (const m of document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"]')) {
      if (m.content) r.srcs.push(m.content);
    }
  } catch (e) {}
  r.files = [];
  try {
    const seen = new Set();
    const fx = /\.(gif|pdf|zip|rar|7z|tar|gz|apk|epub|docx?|xlsx?|pptx?|odt|ods|csv|txt|png|jpe?g|webp|svg|bmp|heic|mp3|m4a|flac|wav|exe|msi|dmg|iso|torrent)(\?|#|$)/i;
    const add = (u) => { if (u && u.indexOf("http") === 0 && !seen.has(u) && r.files.length < 150) { seen.add(u); r.files.push(u); } };
    for (const g of document.images) {
      const gs = g.currentSrc || g.src;
      if (/\.gif(\?|#|$)/i.test(gs) || (g.naturalWidth >= 200 && g.naturalHeight >= 200)) add(gs);
    }
    for (const a of document.querySelectorAll("a[href]")) { if (fx.test(a.href.split("#")[0])) add(a.href); }
  } catch (e) {}
  return r;
}
function send(o) {
  if (!port) connect();
  try { if (port) port.postMessage(o); } catch (e) {}
}
function onMsg(m) {
  if (!m) return;
  if (m.type === "inspect") send(detect());
  else if (m.type === "config") browser.runtime.sendMessage(m).catch(() => {});
  else if (m.type === "cookies") {
    browser.runtime.sendMessage({ type: "cookies", urls: m.urls || [] })
      .then((v) => send({ type: "cookies", reqId: m.reqId, value: v || "" }))
      .catch(() => send({ type: "cookies", reqId: m.reqId, value: "" }));
  }
}
browser.runtime.onMessage.addListener((m) => { if (m && m.type === "media") send({ type: "media", url: m.url }); });
connect();
send(detect());
setInterval(() => send(detect()), 1500);
