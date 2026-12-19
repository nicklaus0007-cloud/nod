const ext = globalThis.browser ?? globalThis.chrome;
const OPENDM_URL = "http://127.0.0.1:45678";

async function init() {
  const statusEl = document.getElementById("status");
  const autoCheck = document.getElementById("autoIntercept");
  const posSelect = document.getElementById("overlayPosition");
  const rememberCheck = document.getElementById("overlayRemember");
  const resetPosBtn = document.getElementById("resetPosBtn");
  const pageBtn = document.getElementById("downloadPageBtn");
  const mediaList = document.getElementById("mediaList");

  let serverCfg = null;
  try {
    const res = await fetch(`${OPENDM_URL}/api/health`);
    if (res.ok) {
      const health = await res.json();
      statusEl.textContent = "NOD " + (health.version || "connecté");
      statusEl.className = "status ok";
      const cfgRes = await fetch(`${OPENDM_URL}/api/config`);
      if (cfgRes.ok) serverCfg = await cfgRes.json();
    } else {
      throw new Error();
    }
  } catch {
    statusEl.textContent = "Hors ligne";
    statusEl.className = "status off";
  }

  const stored = await ext.storage.local.get([
    "autoIntercept",
    "overlayPosition",
    "overlayRememberPosition",
  ]);

  autoCheck.checked = Boolean(stored.autoIntercept);
  posSelect.value =
    serverCfg?.overlay_position || stored.overlayPosition || "top-right";
  rememberCheck.checked =
    typeof serverCfg?.overlay_remember_position === "boolean"
      ? serverCfg.overlay_remember_position
      : stored.overlayRememberPosition !== false;

  autoCheck.addEventListener("change", () => {
    ext.storage.local.set({ autoIntercept: autoCheck.checked });
  });

  const syncOverlayConfig = async () => {
    const overlayPosition = posSelect.value;
    const overlayRememberPosition = rememberCheck.checked;
    await ext.storage.local.set({ overlayPosition, overlayRememberPosition });
    if (serverCfg) {
      serverCfg.overlay_position = overlayPosition;
      serverCfg.overlay_remember_position = overlayRememberPosition;
      fetch(`${OPENDM_URL}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(serverCfg),
      }).catch(() => {});
    }
  };

  posSelect.addEventListener("change", syncOverlayConfig);
  rememberCheck.addEventListener("change", syncOverlayConfig);

  resetPosBtn.addEventListener("click", async () => {
    await ext.storage.local.remove("customOverlayPos");
    window.close();
  });

  const bypass = document.getElementById("bypass");
  const until = (await ext.storage.local.get("bypassUntil")).bypassUntil || 0;
  let expires = until;
  function refreshBypass() {
    const seconds = Math.ceil((expires - Date.now()) / 1000);
    bypass.textContent = seconds > 0 ? "Réactiver l’interception (" + seconds + " s)" :
      "Suspendre l’interception pendant 5 min";
    bypass.disabled = !autoCheck.checked;
  }
  refreshBypass();
  setInterval(refreshBypass, 1000);
  autoCheck.addEventListener("change", refreshBypass);
  bypass.onclick = async () => {
    expires = expires > Date.now() ? 0 : Date.now() + 300000;
    await ext.storage.local.set({bypassUntil: expires});
    refreshBypass();
  };

  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    pageBtn.disabled = true;
    document.getElementById("linksBtn").disabled = true;
    return;
  }
  const host = new URL(tab.url).hostname;
  const exclude = document.getElementById("excludeHost");
  document.getElementById("hostRule").hidden = false;
  document.getElementById("hostName").textContent = "Ne pas intercepter les fichiers de " + host;
  exclude.checked = ((await ext.storage.local.get("excludedHosts")).excludedHosts || []).includes(host);
  exclude.onchange = async () => {
    const hosts = new Set((await ext.storage.local.get("excludedHosts")).excludedHosts || []);
    if (exclude.checked) hosts.add(host);
    else hosts.delete(host);
    await ext.storage.local.set({excludedHosts: [...hosts]});
  };
  async function send(url, button) {
    button.disabled = true;
    const result = await ext.runtime.sendMessage({type: "SEND_TO_OPENDM", url,
      page_url: tab.url, referrer: tab.url}).catch(() => null);
    if (result?.ok) return window.close();
    button.disabled = false;
    button.textContent = "Réessayer";
  }
  pageBtn.onclick = () => send(tab.url, pageBtn);

  const tabId = tab.id;
  const lists = { linksBtn: "links", playlistBtn: "playlist" };
  document.getElementById("playlistBtn").hidden =
    !/[?&]list=|\/playlist\b|\/(@|channel\/|c\/|user\/|sets\/|showcase\/)/i.test(tab.url);
  for (const [name, kind] of Object.entries(lists)) {
    const button = document.getElementById(name);
    button.onclick = async () => {
      button.disabled = true;
      const result = await ext.runtime.sendMessage({type: "SEND_BATCH", kind, tabId}).catch(() => null);
      if (result?.ok) return window.close();
      button.disabled = false;
      button.textContent = serverCfg ? "Rechargez la page, puis réessayez" : "Ouvrez NOD, puis réessayez";
    };
  }
  const {media = []} = await ext.runtime.sendMessage({type: "GET_TAB_MEDIA", tabId});
  if (media.length) mediaList.replaceChildren();
  for (const url of media) {
    const row = document.createElement("div");
    row.className = "media-item";
    const span = document.createElement("span");
    span.className = "media-url";
    span.title = span.textContent = label(url);
    const btn = document.createElement("button");
    btn.className = "mini-btn";
    btn.textContent = "Télécharger";
    btn.onclick = () => send(url, btn);
    row.append(span, btn);
    mediaList.append(row);
  }

  const response = await ext.runtime.sendMessage({type: "RENEW_CHOICES", tabId});
  if (!response?.groups?.length) return;
  const panel = document.getElementById("renew");
  panel.hidden = false;
  for (const {id, items} of response.groups) {
    const select = document.createElement("select");
    const title = "Reprise " + id.slice(0, 8);
    select.setAttribute("aria-label", title);
    select.add(new Option(title + " · Choisir le flux", ""));
    items.forEach(({url}, i) => select.add(new Option((i + 1) + " · " + label(url), String(i))));
    const btn = document.createElement("button");
    btn.textContent = "Reprendre ce téléchargement";
    btn.disabled = true;
    select.onchange = () => { btn.disabled = !select.value; };
    btn.onclick = async () => {
      btn.disabled = select.disabled = true;
      const result = await ext.runtime.sendMessage({type: "RENEW_SELECTED", tabId, id,
        url: items[Number(select.value)].url}).catch(() => null);
      btn.textContent = result?.ok ? "Reprise envoyée" : "Rouvrir le menu et réessayer";
    };
    panel.append(select, btn);
  }
}

// Only display short media identifiers. Signed query strings stay in memory.
function label(url) {
  const link = new URL(url);
  const fields = [];
  for (const [key, value] of link.searchParams) {
    if (/^(id|episode|quality|height|resolution|lang|audio|video)$/i.test(key) &&
        /^[a-z0-9._-]{1,24}$/i.test(value)) fields.push(key + "=" + value);
  }
  return [...fields, link.hostname + link.pathname].join(" · ");
}

init();
