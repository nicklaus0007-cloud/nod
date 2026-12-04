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
      statusEl.textContent = "Connecté";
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

  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  pageBtn.addEventListener("click", () => {
    if (!tab?.url) return;
    ext.runtime.sendMessage({ type: "SEND_TO_OPENDM", url: tab.url }, () => {
      window.close();
    });
  });

  if (tab?.id != null) {
    ext.runtime.sendMessage(
      { type: "GET_TAB_MEDIA", tabId: tab.id },
      (resp) => {
        const items = resp?.media || [];
        if (items.length === 0) return;
        mediaList.innerHTML = "";
        for (const url of items) {
          const row = document.createElement("div");
          row.className = "media-item";
          const span = document.createElement("span");
          span.className = "media-url";
          span.title = url;
          span.textContent = url;

          const btn = document.createElement("button");
          btn.className = "mini-btn";
          btn.textContent = "DL";
          btn.onclick = () => {
            ext.runtime.sendMessage({ type: "SEND_TO_OPENDM", url }, () =>
              window.close()
            );
          };

          row.appendChild(span);
          row.appendChild(btn);
          mediaList.appendChild(row);
        }
      }
    );
  }
}

init();
