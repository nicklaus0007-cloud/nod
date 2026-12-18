import React, { useState } from "react";
import {
  ArrowDown,
  Bookmark,
  Copy,
  Folder,
  HelpCircle,
  History,
  Layers,
  Lock,
  MoreVertical,
  Pause,
  Play,
  Plus,
  RefreshCw,
  HardDrive,
  Settings,
  Share2,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import type { DownloadTask, OpenDmConfig, ProbeResult } from "../types";

interface Props {
  tasks: DownloadTask[];
  config: OpenDmConfig | null;
  privateIds: string[];
  onTogglePrivate: (id: string) => void;
  onOpenVault: () => void;
  onOpenSettings: () => void;
  onOpenWorkflowConfirm: (probe: ProbeResult, url: string, formatId?: string, ext?: string) => void;
  onOpenTaskModal: (task: DownloadTask) => void;
  onRefresh: () => void;
}

type MobileTab = "onglet" | "progression" | "termine";

const PORTALS = [
  { name: "YouTube", url: "https://www.youtube.com", color: "#ef4444", letter: "YT" },
  { name: "Vimeo", url: "https://vimeo.com", color: "#0ea5e9", letter: "V" },
  { name: "Daily", url: "https://www.dailymotion.com", color: "#2563eb", letter: "d" },
  { name: "TikTok", url: "https://www.tiktok.com", color: "#111827", letter: "T" },
];

function formatBytes(bytes?: number | null): string {
  if (bytes == null || bytes === 0) return "—";
  const units = ["o", "Ko", "Mo", "Go"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export const MobileView: React.FC<Props> = ({
  tasks,
  config,
  privateIds,
  onTogglePrivate,
  onOpenVault,
  onOpenSettings,
  onOpenWorkflowConfirm,
  onOpenTaskModal,
  onRefresh,
}) => {
  const [tab, setTab] = useState<MobileTab>("onglet");
  const [urlInput, setUrlInput] = useState("");
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [showFoundMenu, setShowFoundMenu] = useState(false);
  const [showBrowserMenu, setShowBrowserMenu] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [storageTarget, setStorageTarget] = useState<"phone" | "sd">("phone");
  const [bookmarks, setBookmarks] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("opendm-bookmarks") || "[]");
    } catch {
      return [];
    }
  });
  const [error, setError] = useState<string | null>(null);

  const activeTasks = tasks.filter((t) => t.stage !== "completed" && !privateIds.includes(t.id));
  const completedTasks = tasks.filter(
    (t) => t.stage === "completed" && !privateIds.includes(t.id)
  );

  const handleAnalyze = async (targetUrl?: string) => {
    const u = (targetUrl ?? urlInput).trim();
    if (!u) return;
    setUrlInput(u);
    setError(null);
    setProbing(true);
    try {
      const res = await api.probeUrl(u);
      setProbe(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  const quickStartBest = async () => {
    if (!probe) return;
    await api.startDownload({
      url: probe.url,
      filename: probe.filename,
      output_dir:
        storageTarget === "sd" && config?.download_dir
          ? `${config.download_dir}/SD`
          : config?.download_dir,
      segments: config?.default_segments ?? 8,
    });
    setShowFoundMenu(false);
    onRefresh();
    setTab("progression");
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        background: "var(--bg)",
      }}
    >
      {/* Top Mobile Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "10px 12px",
          background: "var(--bg-panel)",
          borderBottom: "1px solid var(--border)",
          position: "relative",
        }}
      >
        <input
          className="input"
          placeholder="Rechercher ou inscrire l'URL..."
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleAnalyze();
          }}
        />
        <button
          className="btn btn-primary"
          onClick={() => handleAnalyze()}
          disabled={probing || !urlInput.trim()}
          title="Analyser"
        >
          <RefreshCw size={15} className={probing ? "spin" : ""} />
        </button>
        <button
          className="btn btn-icon"
          onClick={() => setShowBrowserMenu((v) => !v)}
          aria-label="Menu"
        >
          <MoreVertical size={16} />
        </button>

        {showBrowserMenu && (
          <div
            style={{
              position: "absolute",
              right: 12,
              top: 52,
              width: 210,
              background: "var(--bg-panel)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              padding: 6,
              zIndex: 40,
              boxShadow: "0 10px 25px rgba(0,0,0,0.4)",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <button
              className="cat-item"
              onClick={() => {
                setUrlInput("");
                setProbe(null);
                setShowBrowserMenu(false);
              }}
            >
              <span className="cat-left">
                <Plus size={14} /> Nouvel onglet
              </span>
            </button>
            <button
              className="cat-item"
              onClick={() => {
                if (urlInput) navigator.clipboard?.writeText(urlInput);
                setShowBrowserMenu(false);
              }}
            >
              <span className="cat-left">
                <Copy size={14} /> Copier l'adresse
              </span>
            </button>
            <button
              className="cat-item"
              onClick={() => {
                if (urlInput && !bookmarks.includes(urlInput)) {
                  const next = [urlInput, ...bookmarks].slice(0, 10);
                  setBookmarks(next);
                  localStorage.setItem("opendm-bookmarks", JSON.stringify(next));
                }
                setShowBrowserMenu(false);
              }}
            >
              <span className="cat-left">
                <Bookmark size={14} /> Ajouter aux favoris
              </span>
            </button>
            <button
              className="cat-item"
              onClick={() => {
                if (navigator.share && urlInput) {
                  navigator.share({ url: urlInput }).catch(() => {});
                }
                setShowBrowserMenu(false);
              }}
            >
              <span className="cat-left">
                <Share2 size={14} /> Partager
              </span>
            </button>
            <button
              className="cat-item"
              onClick={() => {
                setTab("termine");
                setShowBrowserMenu(false);
              }}
            >
              <span className="cat-left">
                <History size={14} /> Historique
              </span>
            </button>
            <button
              className="cat-item"
              onClick={() => {
                setShowBrowserMenu(false);
                onOpenSettings();
              }}
            >
              <span className="cat-left">
                <Settings size={14} /> Paramètres
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Main Mobile Content */}
      <div style={{ flex: 1, overflowY: "auto", padding: 14, position: "relative" }}>
        {tab === "onglet" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {/* Social / Video Portals */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, 1fr)",
                gap: 10,
                textAlign: "center",
              }}
            >
              {PORTALS.map((p) => (
                <button
                  key={p.name}
                  className="btn"
                  style={{
                    flexDirection: "column",
                    padding: "10px 6px",
                    justifyContent: "center",
                  }}
                  onClick={async () => {
                    if (/android/i.test(navigator.userAgent)) {
                      try {
                        await fetch("http://127.0.0.1:45679/open-browser", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ url: p.url }),
                        });
                        return;
                      } catch {
                        // fallback to URL probe
                      }
                    }
                    handleAnalyze(p.url);
                  }}
                >
                  <div
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: "50%",
                      background: p.color,
                      color: "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontWeight: 800,
                    }}
                  >
                    {p.letter}
                  </div>
                  <span style={{ fontSize: 11 }}>{p.name}</span>
                </button>
              ))}
            </div>

            <button
              className="btn btn-primary"
              style={{ justifyContent: "center" }}
              onClick={() => setShowHelp((v) => !v)}
            >
              <HelpCircle size={15} />
              COMMENT TÉLÉCHARGER
            </button>

            {showHelp && (
              <div
                style={{
                  background: "var(--bg-panel)",
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  padding: 12,
                  fontSize: 12,
                  color: "var(--text-muted)",
                  lineHeight: 1.5,
                }}
              >
                1. Collez le lien d'une vidéo ou d'un fichier ci-dessus et appuyez sur Analyser.
                <br />
                2. Choisissez votre qualité (4K, 1080p, 720p, MP3) ou cliquez sur le bouton rouge <strong>↓</strong>.
                <br />
                3. Suivez la progression dans l'onglet <strong>Progression</strong> puis retrouvez vos fichiers dans <strong>Terminé</strong>.
              </div>
            )}

            {error && <div className="error-box">{error}</div>}

            {/* Quality / Video Detected Card */}
            {probe && (
              <div
                style={{
                  background: "var(--bg-panel)",
                  border: "1px solid var(--accent)",
                  borderRadius: 12,
                  padding: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ fontWeight: 700, fontSize: 14 }}>
                  {probe.title || probe.filename}
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {probe.content_type === "streaming_video"
                    ? "Vidéo / Streaming détecté"
                    : `Fichier standard • ${formatBytes(probe.total_bytes)}`}
                </div>

                {probe.formats.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {probe.formats.slice(0, 6).map((f) => (
                      <button
                        key={f.format_id}
                        className="btn"
                        style={{ fontSize: 12, borderColor: "var(--accent)" }}
                        onClick={() =>
                          onOpenWorkflowConfirm(probe, probe.url, f.format_id, f.ext)
                        }
                      >
                        {f.resolution || f.ext.toUpperCase()}
                      </button>
                    ))}
                  </div>
                )}

                <button
                  className="btn btn-primary"
                  style={{ justifyContent: "center" }}
                  onClick={() => onOpenWorkflowConfirm(probe, probe.url)}
                >
                  Télécharger maintenant
                </button>
              </div>
            )}

            {bookmarks.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="sidebar-title">Favoris</div>
                {bookmarks.map((b) => (
                  <button
                    key={b}
                    className="btn"
                    style={{ justifyContent: "flex-start", fontSize: 12 }}
                    onClick={() => handleAnalyze(b)}
                  >
                    <Bookmark size={13} color="var(--accent)" />
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {b}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* Floating Red Download Button ("Vidéo trouvée") */}
            {probe && (
              <button
                onClick={() => setShowFoundMenu(true)}
                title="Vidéo trouvée"
                style={{
                  position: "fixed",
                  right: 20,
                  bottom: 84,
                  width: 56,
                  height: 56,
                  borderRadius: "50%",
                  background: "#ef4444",
                  color: "#fff",
                  border: "none",
                  boxShadow: "0 8px 24px rgba(239,68,68,0.5)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  zIndex: 35,
                }}
              >
                <ArrowDown size={26} />
              </button>
            )}
          </div>
        )}

        {tab === "progression" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>PROGRESSION</div>
            {activeTasks.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                Aucun téléchargement en cours.
              </div>
            ) : (
              activeTasks.map((t) => {
                const pct =
                  t.total_bytes && t.total_bytes > 0
                    ? Math.min(100, Math.round((t.downloaded_bytes / t.total_bytes) * 100))
                    : 0;
                return (
                  <div
                    key={t.id}
                    onClick={() => onOpenTaskModal(t)}
                    style={{
                      background: "var(--bg-panel)",
                      border: "1px solid var(--border)",
                      borderRadius: 10,
                      padding: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <div className="filename-main" style={{ flex: 1 }}>
                        {t.filename}
                      </div>
                      <button
                        className="btn btn-icon"
                        onClick={(e) => {
                          e.stopPropagation();
                          api.removeDownload(t.id);
                        }}
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <div className="progress-bar">
                      <div className="progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                    <div
                      className="row"
                      style={{
                        justifyContent: "space-between",
                        fontSize: 12,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span>
                        {formatBytes(t.downloaded_bytes)} / {formatBytes(t.total_bytes)}
                      </span>
                      <span style={{ color: "var(--accent)", fontWeight: 600 }}>
                        {t.speed_bps > 0 ? `${formatBytes(t.speed_bps)}/s` : t.stage}
                      </span>
                      <button
                        className="btn btn-icon"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (t.stage === "paused" || t.stage === "failed") {
                            api.resumeDownload(t.id);
                          } else {
                            api.pauseDownload(t.id);
                          }
                        }}
                      >
                        {t.stage === "paused" || t.stage === "failed" ? (
                          <Play size={14} />
                        ) : (
                          <Pause size={14} />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === "termine" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>TERMINÉ</span>
              <div className="row" style={{ gap: 6 }}>
                <button
                  className="btn"
                  style={{ fontSize: 12 }}
                  onClick={onOpenVault}
                  title="Vidéos Privées (PIN)"
                >
                  <Lock size={14} color="var(--warning)" />
                  Privé ({privateIds.length})
                </button>
              </div>
            </div>

            {/* Storage selector: Téléphone vs Carte SD */}
            <div className="row">
              <button
                className={`btn ${storageTarget === "phone" ? "btn-primary" : ""}`}
                style={{ flex: 1, justifyContent: "center", fontSize: 12 }}
                onClick={() => setStorageTarget("phone")}
              >
                <Smartphone size={14} /> Téléphone
              </button>
              <button
                className={`btn ${storageTarget === "sd" ? "btn-primary" : ""}`}
                style={{ flex: 1, justifyContent: "center", fontSize: 12 }}
                onClick={() => setStorageTarget("sd")}
              >
                <HardDrive size={14} /> Carte SD
              </button>
            </div>

            {completedTasks.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                Aucun fichier terminé.
              </div>
            ) : (
              completedTasks.map((t) => (
                <div
                  key={t.id}
                  onClick={() => onOpenTaskModal(t)}
                  style={{
                    background: "var(--bg-panel)",
                    border: "1px solid var(--border)",
                    borderRadius: 10,
                    padding: 12,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="filename-main">{t.filename}</div>
                    <div className="filename-sub">
                      {formatBytes(t.downloaded_bytes)} • {t.output_path}
                    </div>
                  </div>
                  <div
                    className="row"
                    style={{ gap: 6 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      className="btn btn-icon"
                      title="Déplacer dans Vidéos Privées"
                      onClick={() => onTogglePrivate(t.id)}
                    >
                      <Lock size={14} color="var(--warning)" />
                    </button>
                    <button
                      className="btn btn-icon"
                      title="Supprimer"
                      onClick={() => api.removeDownload(t.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* "Vidéo trouvée" Bottom Action Sheet */}
      {showFoundMenu && probe && (
        <div className="modal-backdrop" onClick={() => setShowFoundMenu(false)}>
          <div
            className="modal"
            style={{ width: 340 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header" style={{ color: "var(--accent)" }}>
              <span>Vidéo trouvée</span>
              <button
                className="btn btn-icon"
                onClick={() => setShowFoundMenu(false)}
              >
                <X size={16} />
              </button>
            </div>
            <button
              className="btn btn-primary"
              style={{ justifyContent: "flex-start" }}
              onClick={quickStartBest}
            >
              <ArrowDown size={15} /> Télécharger
            </button>
            <button
              className="btn"
              style={{ justifyContent: "flex-start" }}
              onClick={() => {
                setShowFoundMenu(false);
                onOpenWorkflowConfirm(probe, probe.url);
              }}
            >
              <Folder size={15} /> Télécharger en tant que...
            </button>
            <button
              className="btn"
              style={{ justifyContent: "flex-start" }}
              onClick={() => {
                window.open(probe.url, "_blank");
                setShowFoundMenu(false);
              }}
            >
              <Play size={15} /> Ouvrir
            </button>
          </div>
        </div>
      )}

      {/* 3-Tab Bottom Navigation Bar */}
      <nav
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          background: "var(--bg-panel)",
          borderTop: "1px solid var(--border)",
          padding: "6px 0",
        }}
      >
        <button
          className="cat-item"
          style={{
            flexDirection: "column",
            alignItems: "center",
            gap: 3,
            color: tab === "onglet" ? "var(--accent)" : "var(--text-muted)",
          }}
          onClick={() => setTab("onglet")}
        >
          <Layers size={18} />
          <span style={{ fontSize: 11 }}>Onglet</span>
        </button>

        <button
          className="cat-item"
          style={{
            flexDirection: "column",
            alignItems: "center",
            gap: 3,
            position: "relative",
            color: tab === "progression" ? "var(--accent)" : "var(--text-muted)",
          }}
          onClick={() => setTab("progression")}
        >
          <ArrowDown size={18} />
          {activeTasks.length > 0 && (
            <span
              style={{
                position: "absolute",
                top: 2,
                right: "30%",
                background: "#ef4444",
                color: "#fff",
                borderRadius: "999px",
                fontSize: 10,
                padding: "0 5px",
                fontWeight: 700,
              }}
            >
              {activeTasks.length}
            </span>
          )}
          <span style={{ fontSize: 11 }}>Progression</span>
        </button>

        <button
          className="cat-item"
          style={{
            flexDirection: "column",
            alignItems: "center",
            gap: 3,
            color: tab === "termine" ? "var(--accent)" : "var(--text-muted)",
          }}
          onClick={() => setTab("termine")}
        >
          <Folder size={18} />
          <span style={{ fontSize: 11 }}>Terminé</span>
        </button>
      </nav>
    </div>
  );
};
