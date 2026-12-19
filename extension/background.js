const ext = globalThis.browser ?? globalThis.chrome;
const OPENDM_URL = "http://127.0.0.1:45678";

const detectedMediaByTab = new Map();

// Une seule barre flottante par onglet : chaque cadre (page, iframes du lecteur…)
// annonce son meilleur média, le plus grand l'emporte, les autres se cachent.
const mediaCandidatesByTab = new Map(); // tabId -> Map(frameId -> { area, ts })
const CANDIDATE_TTL_MS = 4000;

function electFrame(tabId) {
  const frames = mediaCandidatesByTab.get(tabId);
  if (!frames) return null;
  const now = Date.now();
  let winner = null;
  let best = 0;
  for (const [frameId, c] of frames) {
    if (now - c.ts > CANDIDATE_TTL_MS) {
      frames.delete(frameId);
      continue;
    }
    // À surface égale, la page principale (frameId 0) passe avant les iframes.
    if (c.area > best || (c.area === best && winner !== null && frameId < winner)) {
      best = c.area;
      winner = frameId;
    }
  }
  return best > 0 ? winner : null;
}

ext.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") ext.storage.local.set({
    autoIntercept: true,
    overlayPosition: "top-right",
    overlayRememberPosition: true,
  });
  // Après une mise à jour, les anciennes entrées existent encore.
  ext.contextMenus.removeAll().then(() => {
    const all = ["page", "link", "image", "video", "audio", "selection"];
    ext.contextMenus.create({
      id: "opendm-download-target",
      title: "Télécharger avec NOD",
      contexts: ["link", "video", "audio", "image", "page"],
    });
    ext.contextMenus.create({
      id: "nod-page-links",
      title: "Liens, images et vidéos de la page avec NOD…",
      contexts: all,
    });
    ext.contextMenus.create({
      id: "nod-playlist",
      title: "Toute la playlist ou la chaîne avec NOD…",
      contexts: all,
      documentUrlPatterns: ["*://*.youtube.com/*", "*://*.soundcloud.com/*", "*://*.vimeo.com/*",
        "*://*.dailymotion.com/*", "*://*.twitch.tv/*"],
    });
  });
});

ext.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "nod-page-links" || info.menuItemId === "nod-playlist") {
    sendBatch(tab, info.menuItemId === "nod-playlist" ? "playlist" : "links").catch(() => warn(tab?.id));
    return;
  }
  if (info.menuItemId !== "opendm-download-target") return;
  const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl || tab?.url;
  if (targetUrl) {
    const page = info.pageUrl || tab?.url;
    sendToOpenDm({ url: targetUrl, referrer: page, page_url: page, user_agent: navigator.userAgent })
      .catch(() => warn(tab?.id));
  }
});

// NOD fermé ou page illisible : un « ! » s'affiche quelques secondes sur l'icône.
function warn(tabId) {
  const set = (text) => Promise.resolve(ext.action?.setBadgeText({ text, tabId })).catch(() => {});
  set("!");
  setTimeout(() => set(""), 5000);
}

// Liste à choisir dans NOD : playlist entière, ou liens relevés dans la page.
async function sendBatch(tab, kind) {
  if (!/^https?:/i.test(tab?.url || "")) throw new Error("Page non prise en charge");
  const found = kind === "links"
    ? await ext.tabs.sendMessage(tab.id, { type: "COLLECT_LINKS" }, { frameId: 0 })
    : { title: "", items: [] };
  if (!found || (kind === "links" && !found.items.length)) throw new Error("Aucun lien dans cette page");
  const res = await fetch(`${OPENDM_URL}/api/batch/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind,
      url: tab.url,
      title: cleanTitle(found.title),
      items: found.items,
      user_agent: navigator.userAgent,
      cookies: kind === "links" ? await getCookieHeader(tab.url) : undefined,
    }),
  });
  if (!res.ok) throw new Error(`NOD HTTP ${res.status}`);
}

// Taille annoncée par le serveur : Firefox ne la donne pas toujours au début d'un téléchargement.
const announcedSizes = new Map();

function rememberSize(details) {
  if (!["main_frame", "sub_frame", "other"].includes(details.type)) return;
  const size = Number((details.responseHeaders || [])
    .find((h) => h.name.toLowerCase() === "content-length")?.value);
  if (!(size > 0)) return;
  announcedSizes.delete(details.url);
  announcedSizes.set(details.url, size);
  if (announcedSizes.size > 50) announcedSizes.delete(announcedSizes.keys().next().value);
}

function sizeOf(item) {
  return [item.fileSize, item.totalBytes, announcedSizes.get(item.finalUrl), announcedSizes.get(item.url)]
    .find((n) => n > 0);
}

// Clic avec la touche Alt : ce téléchargement reste dans le navigateur.
let altUntil = 0;

// Repère les flux audio / vidéo lus par la page (HLS .m3u8, DASH .mpd, fichiers directs).
// Beaucoup de lecteurs servent la vidéo depuis une adresse sans extension
// (jeton, CDN) : on se fie aussi au type de requête et au Content-Type.
function rememberMedia(tabId, url) {
  if (tabId < 0 || !/^https?:/i.test(url)) return;
  const path = url.toLowerCase().split("?")[0];
  // Morceaux d'un flux déjà repéré par son manifeste : inutiles seuls.
  if (/\.(ts|m4s|aac\.ts|vtt|srt)$/.test(path) || /\/(seg|segment|chunk|frag)[-_]?\d+/.test(path)) return;
  const list = detectedMediaByTab.get(tabId) || [];
  if (list.includes(url)) return;
  list.unshift(url);
  if (list.length > 15) list.pop();
  detectedMediaByTab.set(tabId, list);
}

// Only successful media responses can renew a link. A request alone may be an expired URL.
const confirmed = new Map();
const refreshing = new Set();
const recent = new Map();
const lifetime = 120000;
const authParam = /^(token|access_token|expires?|signature|sig|policy|key-pair-id|hdnts|hdnea|x-amz-(algorithm|credential|date|expires|security-token|signature|signedheaders))$/i;

function forgetTab(tabId) {
  clearTimeout(confirmed.get(tabId)?.timer);
  confirmed.delete(tabId);
  detectedMediaByTab.delete(tabId);
  mediaCandidatesByTab.delete(tabId);
}

function confirmMedia(details) {
  const {tabId, url} = details;
  if (!detectedMediaByTab.get(tabId)?.includes(url)) return;
  const state = confirmed.get(tabId) || {items: new Map(), overflow: false};
  confirmed.set(tabId, state);
  const frame = details.documentUrl || details.originUrl || "";
  const previous = state.items.get(url);
  if (previous && previous.frame === frame && Date.now() - previous.time < 3000) return;
  state.items.set(url, {url, frame, time: Date.now()});
  if (state.items.size > 30) {
    state.items.delete(state.items.keys().next().value);
    state.overflow = true;
  }
  clearTimeout(state.timer);
  state.timer = setTimeout(() => renew(tabId, state).catch(() => {}), 800);
}

async function choices(tabId, state) {
  if (!state || state !== confirmed.get(tabId)) return [];
  const res = await fetch(OPENDM_URL + "/api/refresh/wanted");
  if (!res.ok) throw new Error("NOD indisponible");
  const tasks = await res.json();
  if (!tasks.length) return [];
  const page = (await ext.tabs.get(tabId))?.url;
  if (!page || state !== confirmed.get(tabId)) return [];
  const groups = [];
  for (const [id, time] of recent) if (Date.now() - time >= 15000) recent.delete(id);
  for (const task of tasks) {
    if (recent.has(task.id) || refreshing.has(task.id)) continue;
    if ((task.page_url || task.referrer) !== page) continue;
    let original;
    try { original = new URL(task.url); } catch { continue; }
    const items = [];
    for (const item of state.items.values()) {
      if (Date.now() - item.time > lifetime) continue;
      if (task.referrer && task.referrer !== page && task.referrer !== item.frame) continue;
      const link = new URL(item.url);
      if (link.username || link.password || link.origin !== original.origin ||
          link.pathname !== original.pathname) continue;
      items.push(item);
    }
    if (items.length) groups.push({id: task.id, items, page, requiresChoice: Boolean(task.requires_choice)});
  }
  return groups;
}

async function renew(tabId, state, selection) {
  const groups = await choices(tabId, state);
  for (const group of groups) {
    const {id, items, page} = group;
    if (selection && selection.id !== id) continue;
    const item = selection ? items.find(i => i.url === selection.url) : items[0];
    if (!item || refreshing.has(id) || recent.has(id)) continue;
    if (!selection && (group.requiresChoice || state.overflow || items.length !== 1 ||
        groups.some(g => g !== group && g.items.includes(item)) ||
        [...new URL(item.url).searchParams.keys()].some(key => !authParam.test(key)))) continue;
    refreshing.add(id);
    try {
      const cookies = await getCookieHeader(item.url);
      if ((await ext.tabs.get(tabId))?.url !== page ||
          state !== confirmed.get(tabId) || state.items.get(item.url) !== item) continue;
      if (!selection && [...state.items.values()].some(other =>
          other !== item && Date.now() - other.time <= lifetime &&
          other.url.split("?")[0] === item.url.split("?")[0])) continue;
      const res = await fetch(OPENDM_URL + "/api/downloads/" + encodeURIComponent(id) + "/refresh", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({url: item.url, confirmed: Boolean(selection), referrer: item.frame || page,
          user_agent: navigator.userAgent, cookies}),
      });
      if (res.ok) recent.set(id, Date.now());
      if (selection) return res.ok;
    } finally {
      refreshing.delete(id);
    }
  }
  return false;
}

ext.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    // Nouvelle page dans l'onglet : on oublie les flux de la page précédente.
    if (details.type === "main_frame") forgetTab(details.tabId);
  },
  { urls: ["<all_urls>"] }
);

ext.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.statusCode === 200 && details.method !== "HEAD") rememberSize(details);
    if (![200, 206].includes(details.statusCode) || details.method === "HEAD") return;
    const ct = (
      (details.responseHeaders || []).find((h) => h.name.toLowerCase() === "content-type")
        ?.value || ""
    ).toLowerCase();
    const isManifest = ct.includes("mpegurl") || ct.includes("dash+xml");
    const isMediaType = /^(video|audio)\//.test(ct) && !ct.startsWith("video/mp2t");
    const knownPath = /\.(m3u8|mpd|mp4|m4v|mkv|mov|m4a|mp3|aac|ogg|oga|opus|flac|wav|webm)$/i.test(details.url.split("?")[0]);
    const binary = !ct || ct.startsWith("application/octet-stream");
    const playlist = knownPath && ct.startsWith("text/plain") && /\.(m3u8|mpd)(\?|$)/i.test(details.url);
    if (isManifest || isMediaType || playlist || (binary && (knownPath || details.type === "media"))) {
      rememberMedia(details.tabId, details.url);
      confirmMedia(details);
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

ext.tabs.onRemoved.addListener(forgetTab);

const DEFAULT_EXTENSIONS = [
  "3gp", "7z", "aac", "ace", "aif", "arj", "asf", "avi", "bin", "bz2",
  "exe", "gz", "gzip", "img", "iso", "lzh", "m4a", "m4v", "mkv", "mov",
  "mp3", "mp4", "mpa", "mpe", "mpeg", "mpg", "msi", "msu", "ogg", "ogv",
  "pdf", "plj", "pps", "ppt", "qt", "ra", "rar", "rm", "rmvb", "sea",
  "sit", "sitx", "tar", "tif", "tiff", "wav", "wma", "wmv", "z", "zip",
  "webm", "flac", "opus", "apk", "deb", "rpm", "dmg",
];

function matchesInterceptExtension(item, extensions) {
  const target = (item.filename || item.url || "").split("?")[0].toLowerCase();
  const extMatch = target.split(".").pop();
  if (!extMatch) return false;
  return extensions.includes(extMatch);
}

// Intercept standard browser downloads and hand them to NOD
ext.downloads.onCreated.addListener(async (item) => {
  const { autoIntercept, interceptExtensions, excludedHosts = [], bypassUntil = 0 } = await ext.storage.local.get([
    "autoIntercept",
    "interceptExtensions", "excludedHosts", "bypassUntil",
  ]);
  if (!autoIntercept || bypassUntil > Date.now() || altUntil > Date.now()) return;
  // Match exact hosts, including the referring page when available.
  for (const address of [item.url, item.finalUrl, item.referrer]) {
    if (!address) continue;
    try {
      if (excludedHosts.includes(new URL(address).hostname)) return;
    } catch { return; }
  }
  if (!/^https?:\/\//i.test(item.url || "")) return;

  const healthy = await isOpenDmOnline();
  if (!healthy) return;

  let allowed = interceptExtensions || DEFAULT_EXTENSIONS;
  let minimum = 0;
  try {
    const cfgRes = await fetch(`${OPENDM_URL}/api/config`);
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      minimum = (Number(cfg.intercept_min_kb) || 0) * 1024;
      if (Array.isArray(cfg.intercept_extensions)) {
        allowed = cfg.intercept_extensions.map((s) => s.toLowerCase());
        await ext.storage.local.set({ interceptExtensions: allowed });
      }
    }
  } catch {
    // fallback to cached
  }

  if (!matchesInterceptExtension(item, allowed)) return;
  // Petit fichier laissé au navigateur ; une taille inconnue est confiée à NOD.
  if (minimum && sizeOf(item) < minimum) return;

    try {
      await sendToOpenDm({
        url: item.url,
        filename: item.filename?.split(/[\\/]/).pop() || undefined,
        referrer: item.referrer || undefined,
        user_agent: navigator.userAgent,
      });
      await ext.downloads.cancel(item.id);
      await ext.downloads.erase({ id: item.id });
    } catch (err) {
      console.warn("NOD intercept fallback:", err);
    }
});

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "RENEW_CHOICES" || msg.type === "RENEW_SELECTED") {
    if (sender.url !== ext.runtime.getURL("popup.html")) return false;
    const state = confirmed.get(msg.tabId);
    const action = msg.type === "RENEW_CHOICES"
      ? choices(msg.tabId, state).then(groups => ({ok: true, groups}))
      : renew(msg.tabId, state, msg).then(ok => ({ok}));
    action.then(sendResponse).catch(() => sendResponse({ok: false}));
    return true;
  }
  if (msg.type === "ALT_CLICK") {
    altUntil = Date.now() + 5000;
    return false;
  }
  if (msg.type === "SEND_BATCH") {
    const source = sender?.tab ? Promise.resolve(sender.tab) : ext.tabs.get(msg.tabId);
    source.then((tab) => sendBatch(tab, msg.kind))
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === "MEDIA_CANDIDATE") {
    const tabId = sender?.tab?.id;
    const frameId = sender?.frameId ?? 0;
    if (tabId == null) {
      sendResponse({ show: true, sniffed: 0 });
      return false;
    }
    let frames = mediaCandidatesByTab.get(tabId);
    if (!frames) {
      frames = new Map();
      mediaCandidatesByTab.set(tabId, frames);
    }
    if (msg.area > 0) frames.set(frameId, { area: msg.area, ts: Date.now() });
    else frames.delete(frameId);
    sendResponse({
      show: electFrame(tabId) === frameId,
      sniffed: (detectedMediaByTab.get(tabId) || []).length,
    });
    return false;
  }

  if (msg.type === "GET_TAB_MEDIA") {
    const tabId = msg.tabId ?? sender?.tab?.id;
    sendResponse({
      media: tabId != null ? detectedMediaByTab.get(tabId) || [] : [],
      title: cleanTitle(sender?.tab?.title || ""),
    });
    return true;
  }

  if (msg.type === "GET_OVERLAY_SETTINGS") {
    getOverlaySettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "PROBE_MEDIA") {
    probeUrl(msg.url, msg.referrer, msg.user_agent)
      .then((probe) => sendResponse({ ok: true, probe }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === "SEND_TO_OPENDM") {
    // Flux de lecteur (adresse technique) : le fichier prend le titre de l'onglet.
    let filename = msg.filename;
    if (!filename && msg.useTabTitle) {
      // Nom affiché par le lecteur, sinon titre de l'onglet.
      const title = cleanTitle(msg.title || "") || cleanTitle(sender?.tab?.title || "");
      if (title) filename = `${title}.${msg.target_container || "mp4"}`;
    }
    sendToOpenDm({
      page_url: sender?.tab?.url || msg.page_url,
      url: msg.url,
      filename,
      format_id: msg.format_id,
      target_container: msg.target_container,
      download_subtitles: Boolean(msg.download_subtitles),
      embed_chapters: Boolean(msg.embed_chapters),
      sponsorblock: msg.sponsorblock || undefined,
      referrer: msg.referrer || sender?.tab?.url,
      user_agent: msg.user_agent || navigator.userAgent,
    })
      .then((task) => sendResponse({ ok: true, task }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});

async function getOverlaySettings() {
  const local = await ext.storage.local.get([
    "overlayPosition",
    "overlayRememberPosition",
    "customOverlayPos",
  ]);
  let overlayPosition = local.overlayPosition || "top-right";
  let overlayRememberPosition =
    local.overlayRememberPosition !== undefined
      ? local.overlayRememberPosition
      : true;

  try {
    const res = await fetch(`${OPENDM_URL}/api/config`);
    if (res.ok) {
      const cfg = await res.json();
      if (cfg.overlay_position) overlayPosition = cfg.overlay_position;
      if (typeof cfg.overlay_remember_position === "boolean") {
        overlayRememberPosition = cfg.overlay_remember_position;
      }
      await ext.storage.local.set({
        overlayPosition,
        overlayRememberPosition,
      });
    }
  } catch {
    // Use cached local settings when NOD server is offline
  }

  return {
    overlayPosition,
    overlayRememberPosition,
    customOverlayPos: local.customOverlayPos || null,
  };
}

async function isOpenDmOnline() {
  try {
    const res = await fetch(`${OPENDM_URL}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function probeUrl(url, referrer, user_agent) {
  const res = await fetch(`${OPENDM_URL}/api/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, referrer, user_agent }),
  });
  if (!res.ok) {
    throw new Error(`NOD probe HTTP ${res.status}`);
  }
  return res.json();
}

async function getCookieHeader(url) {
  try {
    if (!ext.cookies?.getAll) return undefined;
    const list = await ext.cookies.getAll({ url });
    if (!list || list.length === 0) return undefined;
    return list.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    return undefined;
  }
}

async function sendToOpenDm(payload) {
  if (!payload.cookies && payload.url) {
    payload.cookies = await getCookieHeader(payload.url);
  }
  const res = await fetch(`${OPENDM_URL}/api/intercept/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`NOD HTTP ${res.status}`);
  }
  return res.json();
}

// Titre d'onglet → nom de fichier : sans le nom du site, sans caractères interdits.
function cleanTitle(raw) {
  let t = String(raw || "").replace(/\s+/g, " ").trim();
  // « Film - Site » / « Film | Site » : on retire le court suffixe du site.
  for (const sep of [" | ", " – ", " — ", " - "]) {
    const i = t.lastIndexOf(sep);
    if (i > 0 && t.length - i - sep.length <= 25) t = t.slice(0, i).trim();
  }
  t = t
    .replace(/\.(mp4|mkv|avi|webm|mov|m4v|ts|m3u8)$/i, "")
    .replace(/^(regarder|voir|watch)\s+/i, "")
    .replace(/\s+(en )?streaming.*$/i, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim();
  return t.slice(0, 150);
}
