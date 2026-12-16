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

ext.runtime.onInstalled.addListener(() => {
  ext.storage.local.set({
    autoIntercept: true,
    overlayPosition: "top-right",
    overlayRememberPosition: true,
  });
  ext.contextMenus.create({
    id: "opendm-download-target",
    title: "Télécharger avec OpenDM",
    contexts: ["link", "video", "audio", "page"],
  });
});

ext.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "opendm-download-target") return;
  const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl || tab?.url;
  if (targetUrl) {
    sendToOpenDm({ url: targetUrl });
  }
});

// Repère les flux audio / vidéo lus par la page (HLS .m3u8, DASH .mpd, fichiers directs).
// Beaucoup de lecteurs servent la vidéo depuis une adresse sans extension
// (jeton, CDN) : on se fie aussi au type de requête et au Content-Type.
function rememberMedia(tabId, url, details) {
  if (tabId < 0 || !/^https?:/i.test(url)) return;
  const path = url.toLowerCase().split("?")[0];
  // Morceaux d'un flux déjà repéré par son manifeste : inutiles seuls.
  if (/\.(ts|m4s|aac\.ts|vtt|srt)$/.test(path) || /\/(seg|segment|chunk|frag)[-_]?\d+/.test(path)) return;
  const list = detectedMediaByTab.get(tabId) || [];
  if (list.includes(url)) return;
  list.unshift(url);
  if (list.length > 15) list.pop();
  detectedMediaByTab.set(tabId, list);
  maybeRefreshExpired(tabId, url, details).catch(() => {});
}

// --- Rafraîchissement des liens expirés (comme IDM) ---
// OpenDM rouvre la page d'origine d'un téléchargement dont le lien a expiré ;
// dès que cette page relit la vidéo, on lui transmet le nouveau lien.
let wantedCache = { at: 0, list: [] };
const recentlyRefreshed = new Map(); // taskId -> horodatage

async function getRefreshWanted() {
  if (Date.now() - wantedCache.at < 3000) return wantedCache.list;
  try {
    const res = await fetch(`${OPENDM_URL}/api/refresh/wanted`);
    wantedCache = { at: Date.now(), list: res.ok ? await res.json() : [] };
  } catch {
    wantedCache = { at: Date.now(), list: [] };
  }
  return wantedCache.list;
}

const sansFragment = (u) => String(u || "").split("#")[0];
const isManifestUrl = (u) => /\.(m3u8|mpd)(\?|$)/i.test(String(u || "").split("?")[0] + "?");

async function maybeRefreshExpired(tabId, mediaUrl, details) {
  const wanted = await getRefreshWanted();
  if (!wanted.length) return;
  let tabUrl = "";
  try {
    tabUrl = (await ext.tabs.get(tabId))?.url || "";
  } catch {
    /* onglet fermé */
  }
  const frameUrl = details?.documentUrl || details?.originUrl || "";
  for (const task of wanted) {
    const last = recentlyRefreshed.get(task.id) || 0;
    if (Date.now() - last < 15000) continue;
    // Même type de lien : liste HLS/DASH ↔ liste, fichier ↔ fichier.
    if (isManifestUrl(task.url) !== isManifestUrl(mediaUrl)) continue;
    const samePage =
      (task.page_url && sansFragment(task.page_url) === sansFragment(tabUrl)) ||
      (task.referrer && frameUrl && sansFragment(task.referrer) === sansFragment(frameUrl)) ||
      (task.referrer && sansFragment(task.referrer) === sansFragment(tabUrl));
    if (!samePage) continue;
    // A replay can load an advert or a different episode before the desired media.
    const original = new URL(task.url);
    const candidate = new URL(mediaUrl);
    if (original.pathname !== candidate.pathname) continue;
    if (original.origin !== candidate.origin) continue;
    recentlyRefreshed.set(task.id, Date.now());
    try {
      const res = await fetch(`${OPENDM_URL}/api/downloads/${task.id}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: mediaUrl,
          referrer: frameUrl || task.referrer || tabUrl,
          user_agent: navigator.userAgent,
          cookies: await getCookieHeader(mediaUrl),
        }),
      });
      if (!res.ok) recentlyRefreshed.delete(task.id);
    } catch (error) {
      recentlyRefreshed.delete(task.id);
      throw error;
    } finally {
      wantedCache.at = 0;
    }
    return;
  }
}

ext.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    // Nouvelle page dans l'onglet : on oublie les flux de la page précédente.
    if (details.type === "main_frame") {
      wantedCache.at = 0;
      detectedMediaByTab.delete(details.tabId);
      mediaCandidatesByTab.delete(details.tabId);
      return;
    }
    const lower = details.url.toLowerCase();
    const path = lower.split("?")[0];
    if (
      lower.includes(".m3u8") ||
      lower.includes(".mpd") ||
      /\.(mp4|m4v|mkv|mov|m4a|mp3|aac|ogg|oga|opus|flac|wav|webm)$/.test(path)
    ) {
      rememberMedia(details.tabId, details.url, details);
    }
  },
  { urls: ["<all_urls>"] }
);

ext.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const ct = (
      (details.responseHeaders || []).find((h) => h.name.toLowerCase() === "content-type")
        ?.value || ""
    ).toLowerCase();
    const isManifest = ct.includes("mpegurl") || ct.includes("dash+xml");
    const isMediaType = /^(video|audio)\//.test(ct) && !ct.startsWith("video/mp2t");
    if (isManifest || isMediaType || (details.type === "media" && !ct.startsWith("text/"))) {
      rememberMedia(details.tabId, details.url, details);
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

ext.tabs.onRemoved.addListener((tabId) => {
  detectedMediaByTab.delete(tabId);
  mediaCandidatesByTab.delete(tabId);
});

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

// Intercept standard browser downloads and hand them to OpenDM
ext.downloads.onCreated.addListener(async (item) => {
  const { autoIntercept, interceptExtensions } = await ext.storage.local.get([
    "autoIntercept",
    "interceptExtensions",
  ]);
  if (!autoIntercept) return;
  if (!item.url || !item.url.startsWith("http")) return;

  const healthy = await isOpenDmOnline();
  if (!healthy) return;

  let allowed = interceptExtensions || DEFAULT_EXTENSIONS;
  try {
    const cfgRes = await fetch(`${OPENDM_URL}/api/config`);
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      if (Array.isArray(cfg.intercept_extensions)) {
        allowed = cfg.intercept_extensions.map((s) => s.toLowerCase());
        await ext.storage.local.set({ interceptExtensions: allowed });
      }
    }
  } catch {
    // fallback to cached
  }

  if (!matchesInterceptExtension(item, allowed)) return;

    try {
      await sendToOpenDm({
        url: item.url,
        filename: item.filename || undefined,
        referrer: item.referrer || undefined,
        user_agent: navigator.userAgent,
      });
      await ext.downloads.cancel(item.id);
      await ext.downloads.erase({ id: item.id });
    } catch (err) {
      console.warn("OpenDM intercept fallback:", err);
    }
});

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
      page_url: sender?.tab?.url,
      url: msg.url,
      filename,
      format_id: msg.format_id,
      target_container: msg.target_container,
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
    // Use cached local settings when OpenDM server is offline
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
    throw new Error(`OpenDM probe HTTP ${res.status}`);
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
    throw new Error(`OpenDM HTTP ${res.status}`);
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
