(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  if (window.__opendmInjected) return;
  window.__opendmInjected = true;

  let settings = {
    overlayPosition: "top-right",
    overlayRememberPosition: true,
    customOverlayPos: null,
  };

  let activeVideo = null;
  let hostEl = null;
  let shadow = null;
  let barEl = null;
  let menuEl = null;
  let isDragging = false;
  let dragOffset = { x: 0, y: 0 };
  let menuOpen = false;

  function loadSettings() {
    ext.runtime.sendMessage({ type: "GET_OVERLAY_SETTINGS" }, (resp) => {
      if (resp?.ok && resp.settings) {
        settings = resp.settings;
        positionBar();
      }
    });
  }

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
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
        background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
        color: #f8fafc;
        border: 1px solid #38bdf8;
        border-radius: 6px;
        box-shadow: 0 6px 20px rgba(0,0,0,0.45);
        font-size: 12px;
        overflow: hidden;
      }
      .opendm-grip {
        padding: 5px 6px;
        cursor: move;
        background: rgba(56, 189, 248, 0.14);
        color: #38bdf8;
        font-weight: 700;
        border-right: 1px solid rgba(56, 189, 248, 0.25);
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
        background: rgba(56, 189, 248, 0.18);
      }
      .opendm-icon {
        width: 0;
        height: 0;
        border-left: 7px solid #22c55e;
        border-top: 5px solid transparent;
        border-bottom: 5px solid transparent;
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
        <span class="opendm-grip" title="Déplacer la fenêtre OpenDM">⋮⋮</span>
        <button class="opendm-btn" id="opendm-main-btn">
          <span class="opendm-icon"></span>
          <span>Télécharger cette vidéo</span>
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

  async function populateFormats() {
    if (!menuEl) return;
    menuEl.innerHTML = `<div class="opendm-item muted">Analyse des flux...</div>`;

    const targetUrl = window.location.href;
    const videoSrc =
      activeVideo?.currentSrc && activeVideo.currentSrc.startsWith("http")
        ? activeVideo.currentSrc
        : null;

    const [probeResp, mediaResp] = await Promise.all([
      new Promise((resolve) =>
        ext.runtime.sendMessage({ type: "PROBE_MEDIA", url: targetUrl }, resolve)
      ),
      new Promise((resolve) =>
        ext.runtime.sendMessage({ type: "GET_TAB_MEDIA" }, resolve)
      ),
    ]);

    menuEl.innerHTML = "";

    const sniffed = mediaResp?.media || [];
    for (const streamUrl of sniffed.slice(0, 6)) {
      const btn = document.createElement("button");
      btn.className = "opendm-item";
      const label = streamUrl.includes(".m3u8")
        ? "Flux HLS (.m3u8)"
        : streamUrl.includes(".mpd")
          ? "Flux DASH (.mpd)"
          : "Flux vidéo (.mp4)";
      btn.textContent = `▶ ${label} — ${streamUrl.split("/").pop()?.split("?")[0] || "stream"}`;
      btn.title = streamUrl;
      btn.onclick = () =>
        triggerDownload({
          url: streamUrl,
          target_container: "mp4",
        });
      menuEl.appendChild(btn);
    }

    // Quick best quality button for page URL (YouTube, etc.)
    const bestBtn = document.createElement("button");
    bestBtn.className = "opendm-item";
    bestBtn.textContent = "★ Télécharger la page (Meilleure qualité MP4)";
    bestBtn.onclick = () =>
      triggerDownload({ url: targetUrl, target_container: "mp4" });
    menuEl.appendChild(bestBtn);

    const formats = probeResp?.ok ? probeResp.probe?.formats || [] : [];
    for (const fmt of formats.slice(0, 10)) {
      const item = document.createElement("button");
      item.className = "opendm-item";
      item.textContent = fmt.label;
      item.onclick = () =>
        triggerDownload({
          url: targetUrl,
          format_id: fmt.format_id,
          target_container: fmt.ext,
        });
      menuEl.appendChild(item);
    }

    if (videoSrc && !sniffed.includes(videoSrc)) {
      const directBtn = document.createElement("button");
      directBtn.className = "opendm-item";
      directBtn.textContent = "Flux direct <video> (.mp4)";
      directBtn.onclick = () => triggerDownload({ url: videoSrc });
      menuEl.appendChild(directBtn);
    }
  }

  function triggerDownload(payload) {
    menuOpen = false;
    if (menuEl) menuEl.classList.remove("open");
    ext.runtime.sendMessage({
      type: "SEND_TO_OPENDM",
      referrer: document.referrer || window.location.href,
      user_agent: navigator.userAgent,
      ...payload,
    });
  }

  function findBestVideo() {
    const videos = Array.from(document.querySelectorAll("video"));
    let best = null;
    let bestArea = 0;
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      if (r.width < 180 || r.height < 100) continue;
      if (r.bottom < 0 || r.top > window.innerHeight) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function positionBar() {
    if (!barEl || isDragging) return;
    activeVideo = findBestVideo();
    if (!activeVideo) {
      barEl.style.display = "none";
      return;
    }

    barEl.style.display = "block";

    // Remembered custom screen position takes precedence if enabled
    if (settings.overlayRememberPosition && settings.customOverlayPos) {
      barEl.style.left = `${settings.customOverlayPos.x}px`;
      barEl.style.top = `${settings.customOverlayPos.y}px`;
      return;
    }

    const rect = activeVideo.getBoundingClientRect();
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

  const observer = new MutationObserver(() => positionBar());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("scroll", positionBar, { passive: true });
  window.addEventListener("resize", positionBar, { passive: true });
  setInterval(positionBar, 1200);
})();
