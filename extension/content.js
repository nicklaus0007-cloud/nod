(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  if (window.__opendmInjected) return;
  window.__opendmInjected = true;

  function message(payload, callback) {
    ext.runtime.sendMessage(payload).then(callback, () => callback?.({ok: false}));
  }

  let settings = {
    overlayPosition: "top-right",
    overlayRememberPosition: true,
    customOverlayPos: null,
  };

  let activeVideo = null; // <video> ou <audio> retenu dans ce cadre
  let activeKind = null; // "video" | "audio" | "stream" (flux détecté sans élément visible)
  // Élection entre cadres : une seule barre par onglet.
  const isTopFrame = window === window.top;
  let elected = false;
  let tabSniffed = 0;
  let lastCandidateArea = -1;
  let hostEl = null;
  let shadow = null;
  let barEl = null;
  let menuEl = null;
  let isDragging = false;
  let dragOffset = { x: 0, y: 0 };
  let menuOpen = false;
  // Après un choix, la barre s'efface (la fenêtre « Info sur le fichier » de NOD prend le relais)
  // jusqu'à ce que l'on change de vidéo.
  let dismissedUrl = null;

  // Pré-analyse : on interroge NOD dès qu'une vidéo est visible,
  // pour que le menu s'ouvre instantanément au clic.
  const probeCache = new Map(); // url -> { promise, result }
  let lastPrefetchUrl = null;

  function requestProbe(url, referrer) {
    let entry = probeCache.get(url);
    if (entry) return entry;
    entry = { result: null, promise: null };
    entry.promise = new Promise((resolve) =>
      message({
        type: "PROBE_MEDIA",
        url,
        referrer: referrer || undefined,
        user_agent: navigator.userAgent,
      }, (resp) => {
        entry.result = resp || { ok: false };
        if (!entry.result.ok) {
          // Échec : on retentera au prochain clic.
          setTimeout(() => probeCache.delete(url), 0);
        }
        resolve(entry.result);
      })
    );
    probeCache.set(url, entry);
    if (probeCache.size > 30) {
      probeCache.delete(probeCache.keys().next().value);
    }
    return entry;
  }

  function prefetchCurrentPage() {
    const url = window.location.href;
    if (url === lastPrefetchUrl) return;
    lastPrefetchUrl = url;
    // YouTube : seulement les pages vidéo (pas l'accueil ni les aperçus au survol).
    if (/(^|\.)youtube\.com$/.test(location.hostname) &&
        !/^\/(watch|shorts\/)/.test(location.pathname)) {
      return;
    }
    requestProbe(url);
  }

  // Options vidéo choisies dans le menu, gardées pour les vidéos suivantes.
  let extras = { subtitles: false, chapters: false, sponsors: "" };
  let autoIntercept = false;
  ext.storage.local.get(["videoExtras", "autoIntercept"]).then((stored) => {
    extras = { ...extras, ...stored.videoExtras };
    autoIntercept = Boolean(stored.autoIntercept);
  }, () => {});

  // Alt maintenu : le navigateur garde le téléchargement qui suit.
  window.addEventListener("pointerdown", (e) => {
    if (e.isTrusted && e.altKey) message({ type: "ALT_CLICK" });
  }, true);

  // Lien magnet : confié à NOD. S'il est fermé, l'application habituelle prend le relais.
  window.addEventListener("click", (e) => {
    if (!e.isTrusted || e.button !== 0 || e.altKey || !autoIntercept) return;
    const link = e.composedPath().find((n) => n instanceof HTMLAnchorElement && /^magnet:\?/i.test(n.href));
    if (!link) return;
    e.preventDefault();
    const address = link.href;
    message({ type: "SEND_TO_OPENDM", url: address }, (resp) => {
      if (!resp?.ok) window.location.href = address;
    });
  }, true);

  // Adresses de la page, demandées par l'extension (menu contextuel ou bouton NOD).
  function collectLinks() {
    const items = new Map();
    const add = (url, title, kind = "") => {
      if (items.size >= 5000 || !/^(https?:|magnet:\?)/i.test(url || "")) return;
      const key = url.startsWith("http") ? url.split("#")[0] : url;
      if (!items.has(key)) items.set(key, { url: key, title: (title || "").replace(/\s+/g, " ").trim().slice(0, 200), kind });
    };
    for (const a of document.querySelectorAll("a[href], area[href]")) {
      // Dans un SVG, href n'est pas du texte.
      if (typeof a.href === "string") add(a.href, a.textContent || a.title);
    }
    for (const img of document.images) {
      // Les pixels de suivi et les petites icônes sont sans intérêt.
      if (img.complete && img.naturalWidth && img.naturalWidth < 32) continue;
      add(img.currentSrc || img.src, img.alt, "image");
    }
    for (const m of document.querySelectorAll("video, audio")) {
      const kind = m.tagName.toLowerCase();
      add(m.currentSrc || m.src, "", kind);
      for (const s of m.querySelectorAll("source")) add(s.src, "", kind);
    }
    return { title: document.title, items: [...items.values()] };
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "COLLECT_LINKS" || !isTopFrame) return false;
    sendResponse(collectLinks());
    return false;
  });

  const isPlaylistPage = () => /[?&]list=/.test(location.search) ||
    (/(^|\.)youtube\.com$/.test(location.hostname) && /^\/(playlist|@|channel\/|c\/|user\/)/.test(location.pathname));

  function loadSettings() {
    message({ type: "GET_OVERLAY_SETTINGS" }, (resp) => {
      if (resp?.ok && resp.settings) {
        settings = resp.settings;
        positionBar();
      }
    });
  }

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.autoIntercept) autoIntercept = Boolean(changes.autoIntercept.newValue);
    if (changes.videoExtras) extras = { ...extras, ...changes.videoExtras.newValue };
    if (changes.overlayPosition) {
      settings.overlayPosition = changes.overlayPosition.newValue || "top-right";
    }
    if (changes.overlayRememberPosition) {
      settings.overlayRememberPosition = Boolean(
        changes.overlayRememberPosition.newValue
      );
    }
    if (changes.customOverlayPos) {
      settings.customOverlayPos = changes.customOverlayPos.newValue || null;
    }
    positionBar();
  });

  function ensureUI() {
    if (hostEl) return;
    hostEl = document.createElement("div");
    hostEl.id = "opendm-floating-host";
    hostEl.style.cssText =
      "position:fixed;z-index:2147483647;top:0;left:0;pointer-events:none;";
    shadow = hostEl.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      .opendm-wrap {
        position: fixed;
        pointer-events: auto;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        user-select: none;
        display: none;
      }
      .opendm-bar {
        display: flex;
        align-items: center;
        background: #141e2e;
        color: #f8fafc;
        border: 1px solid #84adff;
        border-radius: 6px;
        box-shadow: 0 6px 20px rgba(0,0,0,0.45);
        font-size: 12px;
        overflow: hidden;
      }
      .opendm-grip {
        padding: 5px 6px;
        cursor: move;
        background: rgba(62, 120, 255, 0.14);
        color: #84adff;
        font-weight: 700;
        border-right: 1px solid rgba(62, 120, 255, 0.25);
      }
      .opendm-btn {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        background: transparent;
        border: none;
        color: #f8fafc;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .opendm-btn:hover {
        background: rgba(62, 120, 255, 0.18);
      }
      .opendm-icon {
        width: 22px;
        height: 22px;
        background: center / contain no-repeat url("${ext.runtime.getURL("icons/nod-48.png")}");

      }
      .opendm-mini {
        padding: 5px 7px;
        background: transparent;
        border: none;
        border-left: 1px solid rgba(148, 163, 184, 0.25);
        color: #94a3b8;
        cursor: pointer;
        font-size: 12px;
      }
      .opendm-mini:hover {
        color: #f8fafc;
        background: rgba(255,255,255,0.08);
      }
      .opendm-menu {
        margin-top: 4px;
        min-width: 270px;
        max-width: 360px;
        max-height: 280px;
        overflow-y: auto;
        background: #0f172a;
        border: 1px solid #334155;
        border-radius: 8px;
        box-shadow: 0 10px 28px rgba(0,0,0,0.6);
        display: none;
        flex-direction: column;
        padding: 4px;
      }
      .opendm-menu.open {
        display: flex;
      }
      .opendm-item {
        padding: 7px 10px;
        border-radius: 5px;
        border: none;
        background: transparent;
        color: #e2e8f0;
        text-align: left;
        font-size: 12px;
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .opendm-item:hover {
        background: #0284c7;
        color: #fff;
      }
      .opendm-item.option {
        color: #a9c4ff;
      }
      .opendm-item.muted {
        color: #94a3b8;
        cursor: default;
      }
      .opendm-item.muted:hover {
        background: transparent;
        color: #94a3b8;
      }
    `;

    barEl = document.createElement("div");
    barEl.className = "opendm-wrap";
    barEl.innerHTML = `
      <div class="opendm-bar">
        <span class="opendm-grip" title="Déplacer la fenêtre NOD">⋮⋮</span>
        <button class="opendm-btn" id="opendm-main-btn">
          <span class="opendm-icon" aria-hidden="true"></span><strong>NOD</strong>
          <span id="opendm-main-label">Télécharger cette vidéo</span>
          <span>▾</span>
        </button>
        <button class="opendm-mini" id="opendm-reset-btn" title="Replacer sur le coin du média">↺</button>
        <button class="opendm-mini" id="opendm-close-btn" title="Masquer">×</button>
      </div>
      <div class="opendm-menu" id="opendm-menu"></div>
    `;

    shadow.appendChild(style);
    shadow.appendChild(barEl);
    document.documentElement.appendChild(hostEl);

    menuEl = shadow.getElementById("opendm-menu");
    const grip = barEl.querySelector(".opendm-grip");
    const mainBtn = shadow.getElementById("opendm-main-btn");
    const resetBtn = shadow.getElementById("opendm-reset-btn");
    const closeBtn = shadow.getElementById("opendm-close-btn");

    // Draggable anywhere on screen + remembers position
    grip.addEventListener("mousedown", (e) => {
      e.preventDefault();
      isDragging = true;
      const rect = barEl.getBoundingClientRect();
      dragOffset.x = e.clientX - rect.left;
      dragOffset.y = e.clientY - rect.top;
    });

    window.addEventListener("mousemove", (e) => {
      if (!isDragging || !barEl) return;
      const x = Math.max(4, Math.min(window.innerWidth - 220, e.clientX - dragOffset.x));
      const y = Math.max(4, Math.min(window.innerHeight - 40, e.clientY - dragOffset.y));
      barEl.style.left = `${x}px`;
      barEl.style.top = `${y}px`;
    });

    window.addEventListener("mouseup", () => {
      if (!isDragging || !barEl) return;
      isDragging = false;
      const rect = barEl.getBoundingClientRect();
      const pos = { x: Math.round(rect.left), y: Math.round(rect.top) };
      if (settings.overlayRememberPosition) {
        settings.customOverlayPos = pos;
        ext.storage.local.set({ customOverlayPos: pos });
      }
    });

    resetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      settings.customOverlayPos = null;
      ext.storage.local.remove("customOverlayPos");
      positionBar();
    });

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      menuOpen = false;
      menuEl.classList.remove("open");
      barEl.style.display = "none";
    });

    mainBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      menuOpen = !menuOpen;
      if (!menuOpen) {
        menuEl.classList.remove("open");
        return;
      }
      menuEl.classList.add("open");
      await populateFormats();
    });

    document.addEventListener("click", () => {
      if (menuOpen && menuEl) {
        menuOpen = false;
        menuEl.classList.remove("open");
      }
    });
  }

  // Menu affiché tout de suite quand l'analyse exacte n'est pas encore là.
  const QUICK_FORMATS = [
    { label: "MP4 • meilleure qualité", h: null },
    { label: "MP4 • qualité 1080p Full HD", h: 1080 },
    { label: "MP4 • qualité 720p HD", h: 720 },
    { label: "MP4 • qualité 480p", h: 480 },
    { label: "MP4 • qualité 360p", h: 360 },
  ].map(({ label, h }) => ({
    label,
    ext: "mp4",
    format_id: h
      ? `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]`
      : "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best",
  })).concat([{ label: "MP3 • audio seul", ext: "mp3", format_id: "bestaudio/best" }]);

  function addItem(text, onclick, title) {
    const btn = document.createElement("button");
    btn.className = "opendm-item";
    btn.textContent = text;
    if (title) btn.title = /^https?:/i.test(title) ? title.split("?")[0] : title;
    btn.onclick = onclick;
    menuEl.appendChild(btn);
  }

  // Options cochées dans le menu, sans le fermer.
  function addExtras(render) {
    const toggle = (text, change) => {
      addItem(text, (e) => {
        e.stopPropagation();
        change();
        ext.storage.local.set({ videoExtras: extras });
        render();
      });
      menuEl.lastElementChild.classList.add("option");
    };
    const box = (on) => (on ? "☑" : "☐");
    toggle(`${box(extras.subtitles)} Sous-titres`, () => { extras.subtitles = !extras.subtitles; });
    toggle(`${box(extras.chapters)} Chapitres`, () => { extras.chapters = !extras.chapters; });
    if (/(^|\.)youtube\.com$/.test(location.hostname)) {
      const names = { "": "garder", mark: "marquer", remove: "couper" };
      const next = { "": "mark", mark: "remove", remove: "" };
      toggle(`${box(extras.sponsors)} Sponsors : ${names[extras.sponsors] ?? "garder"}`, () => {
        extras.sponsors = next[extras.sponsors] ?? "";
      });
    }
  }

  function addPlaylist() {
    if (!isTopFrame || !isPlaylistPage()) return;
    addItem("Toute la playlist…", () => {
      const button = menuEl.lastElementChild;
      message({ type: "SEND_BATCH", kind: "playlist" }, (resp) => {
        if (!resp?.ok && button) button.textContent = "Ouvrez NOD, puis réessayez";
      });
    }, "Choisir les vidéos de la playlist dans NOD");
  }

  const isVideoFormat = (f) => f.has_video ?? f.ext !== "mp3";

  function streamLabel(url) {
    const path = url.toLowerCase().split("?")[0];
    if (path.includes(".m3u8")) return "Flux HLS";
    if (path.includes(".mpd")) return "Flux DASH";
    const ext = path.match(/\.(mp4|m4v|mkv|mov|webm|m4a|mp3|aac|ogg|opus|flac|wav)$/)?.[1];
    const episode = new URL(url).searchParams.get("episode");
    const suffix = episode && /^[0-9]{1,5}$/.test(episode) ? " · épisode " + episode : "";
    return (ext ? "Fichier ." + ext : "Flux du lecteur") + suffix;
  }

  // Adresse directe lue par le <video>/<audio> (hors blob: des lecteurs MSE).
  function playerSource() {
    const src = activeVideo?.currentSrc || "";
    return /^https?:/i.test(src) ? src : null;
  }

  const isManifest = (u) => /\.(m3u8|mpd)(\?|$)/i.test(u) || /\.(m3u8|mpd)/i.test(u.split("?")[0]);

  // Un lecteur HLS charge d'abord la liste « maître » puis une liste par qualité :
  // on ne garde que la première chargée (la maître), yt-dlp en tirera les qualités.
  // Préserver les épisodes distincts servis par le même chemin.
  function pickStreams(sniffed) {
    const direct = playerSource();
    const list = [...(sniffed || [])].reverse(); // du plus ancien au plus récent
    const manifest = direct && isManifest(direct) ? direct : list.find(isManifest) || null;
    const files = [];
    const seen = new Set();
    for (const u of [direct, ...(sniffed || [])]) {
      if (!u || isManifest(u)) continue;
      const link = new URL(u);
      // Firefox : searchParams.keys() n'est pas itérable dans un script de contenu
      // (l'erreur laissait le menu vide). On filtre donc le texte de la requête.
      link.search = link.search.slice(1).split("&").filter((part) =>
        !/^(token|access_token|expires?|signature|sig|policy|key-pair-id|hdnts|hdnea)(=|$)/i.test(part)
      ).join("&");
      const key = link.href;
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(u);
    }
    return { manifest, files: files.slice(0, 3), direct };
  }

  // Nom affiché par le lecteur : dans une iframe de lecteur, son titre de page est
  // en général le nom du fichier (ex. « Film.2026.1080p.WEBRip.x264 »).
  function playerTitle() {
    if (isTopFrame) return "";
    const generic = /^(video|vidéo|player|lecteur|embed|watch|loading|untitled|stream)$/i;
    const candidates = [
      document.title,
      document.querySelector('meta[property="og:title"]')?.content,
      document.querySelector('meta[name="title"]')?.content,
    ];
    for (const c of candidates) {
      const t = (c || "").replace(/\s+/g, " ").trim();
      if (t.length >= 3 && !generic.test(t) && !/^https?:/i.test(t)) return t;
    }
    return "";
  }

  function addTitle(text) {
    if (!text) return;
    const el = document.createElement("div");
    el.className = "opendm-item";
    el.style.cssText = "opacity:.8;cursor:default;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px;";
    el.textContent = `🎬 ${text}`;
    el.title = text;
    menuEl.appendChild(el);
  }

  function addNote(text) {
    const el = document.createElement("div");
    el.className = "opendm-item";
    el.style.cssText = "opacity:.7;cursor:default;";
    el.textContent = text;
    menuEl.appendChild(el);
  }

  const streamDownload = (url, extra) =>
    triggerDownload({
      url,
      referrer: window.location.href, // page du lecteur : exigée par le serveur vidéo
      useTabTitle: true,
      title: playerTitle() || undefined,
      ...extra,
    });

  // ctx : { pageFormats, pageState, sniffed, title, manifestProbe }
  //  pageState / manifestProbe.state : "pending" | "ok" | "none"
  function renderMenu(targetUrl, ctx) {
    if (!menuEl) return;
    menuEl.innerHTML = "";
    const isAudio = activeKind !== "video";

    // 1. Page connue de yt-dlp (YouTube, etc.) : qualités exactes.
    if (ctx.pageState === "ok" && ctx.pageFormats.length) {
      for (const fmt of ctx.pageFormats) {
        addItem(fmt.label, () =>
          triggerDownload({ url: targetUrl, format_id: fmt.format_id, target_container: fmt.ext })
        );
      }
      addExtras(() => renderMenu(targetUrl, ctx));
      addPlaylist();
      return;
    }

    const { manifest, files, direct } = pickStreams(ctx.sniffed);
    const hasStreams = Boolean(manifest || files.length);

    if (hasStreams) {
      addTitle(playerTitle() || ctx.title);
      // 2. Flux HLS / DASH : une entrée par qualité (analysée par yt-dlp).
      if (manifest) {
        const mp = ctx.manifestProbe || { state: "pending", formats: [] };
        const videoFormats = mp.state === "ok" ? mp.formats.filter(isVideoFormat) : [];
        if (videoFormats.length) {
          for (const fmt of videoFormats) {
            addItem(fmt.label, () =>
              streamDownload(manifest, { format_id: fmt.format_id, target_container: fmt.ext })
            , manifest);
          }
        } else {
          addItem(
            `${isAudio ? "Audio" : "MP4"} • meilleure qualité${mp.state === "pending" ? " (analyse des qualités…)" : ""}`,
            () => streamDownload(manifest, { target_container: isAudio ? "m4a" : "mp4" }),
            manifest
          );
        }
        // Autres formats de fichier pour la meilleure qualité.
        if (!isAudio) {
          addItem("MKV • meilleure qualité disponible", () =>
            streamDownload(manifest, {
              format_id: "bestvideo+bestaudio/best",
              target_container: "mkv",
            }), "Conteneur Matroska : accepte toutes les pistes (audio, sous-titres)");
          addItem("TS • flux audio et vidéo combiné", () =>
            streamDownload(manifest, { format_id: "best", target_container: "ts" }),
            "Export MPEG-TS avec FFmpeg, sans réencodage");
        }
        const audioFormats = mp.formats.filter((f) => !isVideoFormat(f));
        for (const fmt of audioFormats.length ? audioFormats
          : [{ label: "MP3 • audio seul", ext: "mp3", format_id: "bestaudio/best" }]) {
          addItem(fmt.label, () =>
            streamDownload(manifest, { format_id: fmt.format_id, target_container: fmt.ext }));
        }
      }
      // 3. Fichiers directs lus par le lecteur.
      for (const u of files) {
        const label = u === direct
          ? `${isAudio ? "Audio" : "MP4"} • ${isAudio ? "son" : "vidéo"} du lecteur`
          : `▶ ${streamLabel(u)}`;
        addItem(label, () => streamDownload(u, {}), u);
      }
      // Qualités génériques de la page seulement tant que l'analyse de la page n'a pas
      // conclu qu'elle n'est pas prise en charge.
      if (ctx.pageState === "pending" && !manifest) {
        for (const fmt of ctx.pageFormats) {
          addItem(fmt.label, () =>
            triggerDownload({ url: targetUrl, format_id: fmt.format_id, target_container: fmt.ext })
          );
        }
      }
      return;
    }

    if (ctx.pageState === "none") {
      addNote("Lancez la lecture : la vidéo apparaîtra ici.");
      return;
    }

    for (const fmt of ctx.pageFormats) {
      addItem(fmt.label, () =>
        triggerDownload({ url: targetUrl, format_id: fmt.format_id, target_container: fmt.ext })
      );
    }
  }

  async function populateFormats() {
    if (!menuEl) return;
    const targetUrl = window.location.href;
    const pageEntry = requestProbe(targetUrl);

    // yt-dlp connaît l'adresse seulement si l'analyse renvoie un flux avec des qualités.
    const exactFormats = (r) =>
      r?.ok && r.probe?.content_type === "streaming_video" ? r.probe?.formats || [] : [];
    const stateOf = (r) => (r ? (exactFormats(r).length ? "ok" : "none") : "pending");

    const ctx = {
      pageFormats: pageEntry.result ? exactFormats(pageEntry.result) : QUICK_FORMATS,
      pageState: stateOf(pageEntry.result),
      sniffed: [],
      title: "",
      manifestProbe: null,
    };
    const stillOpen = () => menuOpen && window.location.href === targetUrl;
    const render = () => stillOpen() && renderMenu(targetUrl, ctx);
    render();

    const media = await new Promise((resolve) =>
      message({ type: "GET_TAB_MEDIA" }, (r) => {
        void ext.runtime.lastError;
        resolve(r || {});
      })
    );
    ctx.sniffed = media.media || [];
    ctx.title = media.title || "";

    // Liste maître HLS / DASH : analysée avec le Referer du lecteur pour en tirer les qualités.
    const { manifest } = pickStreams(ctx.sniffed);
    let manifestPromise = null;
    if (manifest) {
      const mEntry = requestProbe(manifest, targetUrl);
      const toState = (r) => ({ state: stateOf(r), formats: exactFormats(r) });
      ctx.manifestProbe = mEntry.result ? toState(mEntry.result) : { state: "pending", formats: [] };
      if (!mEntry.result) {
        manifestPromise = mEntry.promise.then((r) => {
          ctx.manifestProbe = toState(r);
          render();
        });
      }
    }
    render();

    const pagePromise = pageEntry.result
      ? null
      : pageEntry.promise.then((r) => {
          ctx.pageFormats = exactFormats(r);
          ctx.pageState = stateOf(r);
          render();
        });
    await Promise.all([manifestPromise, pagePromise]);
  }

  function triggerDownload(payload) {
    menuOpen = false;
    if (menuEl) menuEl.classList.remove("open");
    dismissedUrl = window.location.href;
    if (barEl) barEl.style.display = "none";
    message({
      type: "SEND_TO_OPENDM",
      // Page intégrée (iframe) : la page parente ; flux : la page du lecteur (dans payload).
      referrer: document.referrer || window.location.href,
      user_agent: navigator.userAgent,
      ...(payload.format_id ? {
        download_subtitles: extras.subtitles,
        embed_chapters: extras.chapters,
        sponsorblock: /(^|\.)youtube\.com$/.test(location.hostname) ? extras.sponsors : "",
      } : {}),
      ...payload,
    });
  }

  function findBestMedia() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      if (r.width < 180 || r.height < 100) continue;
      if (r.bottom < 0 || r.top > window.innerHeight) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    if (best) return { el: best, kind: "video", area: bestArea };

    // Musique : un <audio> (même invisible) qui a une source.
    for (const a of document.querySelectorAll("audio")) {
      if (a.currentSrc || a.src || a.querySelector("source")) {
        return { el: a, kind: "audio", area: 1 };
      }
    }
    // Page principale sans élément exploitable mais flux audio/vidéo détectés par l'extension.
    if (isTopFrame && tabSniffed > 0) return { el: null, kind: "stream", area: 0.5 };
    return null;
  }

  function prefetchManifest() {
    message({ type: "GET_TAB_MEDIA" }, (r) => {
      void ext.runtime.lastError;
      const { manifest } = pickStreams(r?.media || []);
      if (manifest) requestProbe(manifest, window.location.href);
    });
  }

  // Annonce le média de ce cadre au service d'arrière-plan, qui désigne le seul cadre
  // autorisé à afficher la barre.
  function reportCandidate(force) {
    const media = findBestMedia();
    const area = media ? Math.round(media.area) : 0;
    if (!force && area === lastCandidateArea) return;
    lastCandidateArea = area;
    try {
      message({ type: "MEDIA_CANDIDATE", area }, (resp) => {
        void ext.runtime.lastError;
        const show = Boolean(resp?.show);
        const sniffedBefore = tabSniffed;
        tabSniffed = resp?.sniffed || 0;
        // Nouveau flux repéré : analyse de ses qualités en avance, pour un menu instantané.
        if (show && tabSniffed && tabSniffed !== sniffedBefore) prefetchManifest();
        if (show !== elected) {
          elected = show;
          positionBar();
        }
      });
    } catch {
      // Extension rechargée : ce script orphelin ne doit plus rien afficher.
      elected = false;
      if (barEl) barEl.style.display = "none";
    }
  }

  function positionBar() {
    if (!barEl || isDragging) return;
    const media = findBestMedia();
    activeVideo = media?.el || null;
    activeKind = media?.kind || null;
    if (dismissedUrl && dismissedUrl !== window.location.href) dismissedUrl = null;
    if (!media || !elected || dismissedUrl) {
      barEl.style.display = "none";
      return;
    }

    const label = shadow.getElementById("opendm-main-label");
    if (label) {
      label.textContent =
        activeKind === "video" ? "Télécharger cette vidéo" : "Télécharger ce média";
    }
    barEl.style.display = "block";
    prefetchCurrentPage();

    // Remembered custom screen position takes precedence if enabled
    if (settings.overlayRememberPosition && settings.customOverlayPos) {
      barEl.style.left = `${settings.customOverlayPos.x}px`;
      barEl.style.top = `${settings.customOverlayPos.y}px`;
      return;
    }

    // Pas d'élément visible (audio, flux) : coin de la fenêtre.
    const rect = activeVideo && activeKind === "video"
      ? activeVideo.getBoundingClientRect()
      : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const barW = barEl.offsetWidth || 235;
    const barH = 30;
    const margin = 8;

    let x = rect.right - barW - margin;
    let y = rect.top + margin;

    switch (settings.overlayPosition) {
      case "top-left":
        x = rect.left + margin;
        y = rect.top + margin;
        break;
      case "bottom-right":
        x = rect.right - barW - margin;
        y = rect.bottom - barH - margin;
        break;
      case "bottom-left":
        x = rect.left + margin;
        y = rect.bottom - barH - margin;
        break;
      case "top-right":
      default:
        x = rect.right - barW - margin;
        y = rect.top + margin;
        break;
    }

    x = Math.max(4, Math.min(window.innerWidth - barW - 4, x));
    y = Math.max(4, Math.min(window.innerHeight - barH - 4, y));

    barEl.style.left = `${Math.round(x)}px`;
    barEl.style.top = `${Math.round(y)}px`;
  }

  ensureUI();
  loadSettings();

  const observer = new MutationObserver(() => {
    reportCandidate(false);
    positionBar();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("scroll", positionBar, { passive: true });
  window.addEventListener("resize", positionBar, { passive: true });
  setInterval(() => {
    reportCandidate(true);
    positionBar();
  }, 1200);
  reportCandidate(true);
})();
