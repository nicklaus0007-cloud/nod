import React, { useEffect, useState } from "react";
import {
  Search, ArrowUp, ListFilter, PictureInPicture2,
  Plus,
  Pause,
  Play,
  Trash2,
  Settings,
  FolderOpen,
  Film,
  Music,
  FileText,
  Archive,
  Package,
  Layers,
  Sun,
  Moon,
  ListPlus,
  ClipboardCheck,
  Clipboard,
  Smartphone,
  Lock,
} from "lucide-react";
import { api, isDesktopApp } from "./api";
import { BandwidthChart } from "./components/BandwidthChart";
import { BatchDownloadModal } from "./components/BatchDownloadModal";
import { MobileView } from "./components/MobileView";
import { PrivateVaultModal } from "./components/PrivateVaultModal";
import {
  DownloadWorkflowModal,
  type WorkflowStep,
} from "./components/DownloadWorkflowModal";
import { SettingsModal } from "./components/SettingsModal";
import type {
  DownloadStage,
  DownloadTask,
  FileCategory,
  OpenDmConfig,
  ToolStatus,
} from "./types";

const CATEGORIES: { id: FileCategory; label: string; icon: React.ReactNode }[] = [
  { id: "all", label: "Tous", icon: <Layers size={15} color="var(--accent)" /> },
  { id: "videos", label: "Vidéos", icon: <Film size={15} color="var(--cat-video)" /> },
  { id: "music", label: "Musique", icon: <Music size={15} color="var(--cat-music)" /> },
  { id: "programs", label: "Programmes", icon: <Package size={15} color="var(--cat-prog)" /> },
  { id: "documents", label: "Documents", icon: <FileText size={15} color="var(--cat-doc)" /> },
  { id: "compressed", label: "Archives", icon: <Archive size={15} color="var(--cat-archive)" /> },
  { id: "other", label: "Autres", icon: <FolderOpen size={15} color="var(--cat-folder)" /> },
];

function formatBytes(bytes?: number | null): string {
  if (bytes == null || bytes === 0) return "—";
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatEta(sec?: number | null): string {
  if (sec == null) return "—";
  if (sec === 0) return "0s";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function stageLabel(stage: DownloadStage): string {
  switch (stage) {
    case "initializing":
      return "Initialisation";
    case "intercepted":
      return "Intercepté";
    case "queued":
      return "En file";
    case "scheduled":
      return "Planifié";
    case "detecting_content":
      return "Analyse";
    case "downloading_file":
      return "Téléchargement";
    case "processing_stream":
      return "Streaming";
    case "assembling_and_muxing":
      return "Assemblage / Muxing";
    case "post_processing":
      return "Post-traitement";
    case "completed":
      return "Terminé";
    case "paused":
      return "En pause";
    case "failed":
      return "Erreur";
    case "canceled":
      return "Annulé";
  }
}

function stageClass(stage: DownloadStage): string {
  if (stage === "completed") return "completed";
  if (stage === "failed") return "failed";
  if (stage === "paused" || stage === "scheduled" || stage === "queued") return "paused";
  return "active";
}

export function App() {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [category, setCategory] = useState<FileCategory>("all");
  const [workflow, setWorkflow] = useState<{
    step: WorkflowStep;
    taskId?: string | null;
    intercept?: import("./types").PendingIntercept | null;
  } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showBatch, setShowBatch] = useState(false);
  const [showVault, setShowVault] = useState(false);
  const [mobileMode, setMobileMode] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      (window.innerWidth <= 768 || /android/i.test(navigator.userAgent))
  );
  const [privateIds, setPrivateIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("opendm-private-ids") || "[]");
    } catch {
      return [];
    }
  });
  const privateRef = React.useRef(privateIds);
  privateRef.current = privateIds;
  const togglePrivate = (id: string) => {
    setPrivateIds((prev) => {
      const next = prev.includes(id)
        ? prev.filter((x) => x !== id)
        : [...prev, id];
      localStorage.setItem("opendm-private-ids", JSON.stringify(next));
      return next;
    });
  };
  const [clipboardWatch, setClipboardWatch] = useState<boolean>(
    () => localStorage.getItem("opendm-clipwatch") === "true"
  );
  const lastClipboardUrl = React.useRef<string>("");
  const [tools, setTools] = useState<ToolStatus | null>(null);
  const [config, setConfig] = useState<OpenDmConfig | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState("");
  useEffect(() => {
    if (!isDesktopApp()) return;
    const read = () => api.bridgeStatus().then(setBridgeStatus).catch(() => setBridgeStatus("État du navigateur inconnu"));
    void read();
    const timer = setInterval(read, 2000);
    return () => clearInterval(timer);
  }, []);
  const [backendOnline, setBackendOnline] = useState(true);
  const [theme, setTheme] = useState<"flux" | "nordic">(
    () => (localStorage.getItem("opendm-theme") as "flux" | "nordic") || "flux"
  );
  const [mode, setMode] = useState<"dark" | "light">(
    () => (localStorage.getItem("opendm-mode") as "dark" | "light") || "dark"
  );
  const [speedHistory, setSpeedHistory] = useState<number[]>(() =>
    Array(40).fill(0)
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-mode", mode);
    localStorage.setItem("opendm-theme", theme);
    localStorage.setItem("opendm-mode", mode);
  }, [theme, mode]);

  useEffect(() => {
    localStorage.setItem("opendm-clipwatch", String(clipboardWatch));
    if (!clipboardWatch) return;

    const checkClipboard = async () => {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (
          (text.startsWith("http://") || text.startsWith("https://")) &&
          !text.includes(" ") &&
          text !== lastClipboardUrl.current
        ) {
          lastClipboardUrl.current = text;
          const probe = await api.probeUrl(text);
          setWorkflow({
            step: "confirm",
            taskId: null,
            intercept: {
              id: crypto.randomUUID(),
              url: text,
              filename: probe.filename,
              probe,
              created_at: new Date().toISOString(),
            },
          });
        }
      } catch {
        // Clipboard permission denied or empty
      }
    };

    window.addEventListener("focus", checkClipboard);
    return () => window.removeEventListener("focus", checkClipboard);
  }, [clipboardWatch]);

  const refresh = async () => {
    try {
      const list = await api.listDownloads();
      setTasks(list);
      setBackendOnline(true);

      const hiddenIds = new Set(privateRef.current);
      const totalBps = list.reduce((acc, t) => acc + (hiddenIds.has(t.id) ? 0 : t.speed_bps || 0), 0);
      setSpeedHistory((prev) => [...prev.slice(1), totalBps]);

      // Dans l'application de bureau, chaque capture ouvre sa propre fenêtre
      // « Info sur le fichier » (côté Rust) ; ici seulement en mode navigateur.
      const pending = isDesktopApp() ? null : await api.takePendingIntercept();
      if (pending) {
        setWorkflow({
          step: "confirm",
          taskId: null,
          intercept: pending,
        });
      }
    } catch {
      setBackendOnline(false);
    }
  };

  useEffect(() => {
    api.getToolStatus().then(setTools).catch(() => {});
    api.getConfig().then(setConfig).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 750);
    return () => clearInterval(timer);
  }, []);

  const [fileQueue, setFileQueue] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [compact, setCompact] = useState(false);
  const [working, setWorking] = useState(false);
  const [queueError, setQueueError] = useState("");
  const hidden = new Set(privateIds);
  const visible = tasks.filter(t => !hidden.has(t.id));
  const clock = (n: number) => [Math.floor(n/60),n%60].map(x=>String(x).padStart(2,"0")).join(":");
  function queueLabel(t: DownloadTask) {
    const w = t.window;
    if (!w) return "Sans créneau";
    const days = w.days === 127 ? "Tous les jours" :
      ["Lu","Ma","Me","Je","Ve","Sa","Di"].filter((_,i)=>w.days & (1<<i)).join(" ");
    return w.name + " · " + days + " · " + clock(w.start) + "–" + clock(w.end);
  }
  const queues = [...new Set(visible.map(queueLabel))];
  const selectedQueue = queues.includes(fileQueue) ? fileQueue : "";
  const needle = query.trim().toLocaleLowerCase();
  const running = (t: DownloadTask) => ["queued","downloading_file","processing_stream"].includes(t.stage);
  const pausable = (t: DownloadTask) => running(t) || Boolean(t.window && t.stage === "scheduled");
  const filtered = visible.filter(t =>
    (!selectedQueue || queueLabel(t) === selectedQueue) &&
    (category === "all" || category === t.category) &&
    (status === "all" || (status === "active" ? running(t) : status === "priority" ? t.priority : t.stage === status)) &&
    (!needle || t.filename.toLocaleLowerCase().includes(needle))
  );
  const countFor = (cat: FileCategory) =>
    cat === "all" ? visible.length : visible.filter(t => t.category === cat).length;

  async function changeVisible(pause: boolean) {
    const targets = filtered.filter(t => pause ? pausable(t) : t.stage === "paused");
    setWorking(true);
    setQueueError("");
    let failed = 0;
    try {
      for (const t of targets) {
        try {
          if (pause) await api.pauseDownload(t.id);
          else await api.resumeDownload(t.id);
        } catch { failed++; }
      }
      if (failed) setQueueError("Actions non appliquées sur " + failed + " fichier(s). Vérifiez leur état.");
      await refresh();
    } finally { setWorking(false); }
  }

  return (
    <div className="app-shell">
      <header className="toolbar">
        <div className="brand">
          <img width="46" height="46" src="/nod.png" alt="" />
          <div className="wordmark">NOD<small>New Open Download</small></div>
        </div>

        <div className="toolbar-actions">
          <select
            className="theme-select"
            value={theme}
            onChange={(e) => setTheme(e.target.value as "flux" | "nordic")}
            title="Palette visuelle"
          >
            <option value="flux">Bleu NOD</option>
            <option value="nordic">Nordique</option>
          </select>
          <button
            className="btn btn-icon"
            onClick={() => setMode((m) => (m === "dark" ? "light" : "dark"))}
            title={mode === "dark" ? "Passer en mode clair" : "Passer en mode sombre"}
          >
            {mode === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button
            className="btn btn-icon"
            onClick={() => setMobileMode((v) => !v)}
            title={mobileMode ? "Passer en vue Desktop" : "Prévisualiser vue Mobile Android"}
            style={
              mobileMode
                ? { borderColor: "var(--accent)", color: "var(--accent)" }
                : undefined
            }
          >
            <Smartphone size={15} />
          </button>
          <button
            className="btn btn-icon"
            onClick={() => setShowVault(true)}
            title="Vidéos Privées (Code PIN)"
          >
            <Lock size={15} color="var(--warning)" />
          </button>
          <button
            className="btn btn-icon"
            onClick={() => setClipboardWatch((v) => !v)}
            title={
              clipboardWatch
                ? "Surveillance du presse-papiers activée"
                : "Activer la surveillance du presse-papiers"
            }
            style={
              clipboardWatch
                ? { borderColor: "var(--accent)", color: "var(--accent)" }
                : undefined
            }
          >
            {clipboardWatch ? (
              <ClipboardCheck size={15} />
            ) : (
              <Clipboard size={15} />
            )}
          </button>
          <button
            className="btn"
            onClick={() => setShowBatch(true)}
            title="Télécharger une liste d'URLs"
          >
            <ListPlus size={15} />
            Ajouter un lot
          </button>
          <button
            className="btn btn-primary"
            onClick={() => setWorkflow({ step: "select", taskId: null })}
          >
            <Plus size={15} />
            Ajouter une URL
          </button>
          <button
            className="btn"
            onClick={() => setShowSettings(true)}
            title="Paramètres"
          >
            <Settings size={15} />
            Paramètres
          </button>
        </div>
      </header>

      {mobileMode ? (
        <MobileView
          tasks={tasks}
          config={config}
          privateIds={privateIds}
          onTogglePrivate={togglePrivate}
          onOpenVault={() => setShowVault(true)}
          onOpenSettings={() => setShowSettings(true)}
          onOpenWorkflowConfirm={(probe, url, formatId, ext) =>
            setWorkflow({
              step: "confirm",
              taskId: null,
              intercept: {
                id: crypto.randomUUID(),
                url,
                filename: probe.filename,
                format_id: formatId,
                target_container: ext,
                probe,
                created_at: new Date().toISOString(),
              },
            })
          }
          onOpenTaskModal={(t) =>
            setWorkflow({
              step: t.stage === "completed" ? "complete" : "progress",
              taskId: t.id,
            })
          }
          onRefresh={refresh}
        />
      ) : (
      <>
      <div className="workspace">
        <aside className="sidebar">
          <div className="sidebar-title">Catégories</div>
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              className={`cat-item ${category === c.id ? "active" : ""}`}
              onClick={() => setCategory(c.id)}
            >
              <span className="cat-left">
                {c.icon}
                {c.label}
              </span>
              <span className="cat-count">{countFor(c.id)}</span>
            </button>
          ))}
        </aside>

        <main className={compact ? "main-content compact-list" : "main-content"}>
          {(visible.length > 0 || query || status !== "all") && (
            <div className="queue-tools">
              <label className="queue-search"><Search size={16} />
                <input type="search" aria-label="Rechercher un fichier" placeholder="Rechercher un fichier"
                  value={query} onChange={e => setQuery(e.target.value)} />
              </label>
              <select aria-label="Filtrer les téléchargements" value={status} onChange={e => setStatus(e.target.value)}>
                <option value="all">Tous les états</option><option value="active">En cours et en attente</option>
                <option value="queued">En attente</option><option value="scheduled">Planifiés</option>
                <option value="paused">En pause</option><option value="failed">Échecs</option>
                <option value="completed">Terminés</option><option value="priority">Prioritaires</option>
              </select>
              {visible.some(t=>t.window) && <select aria-label="File de téléchargement" value={selectedQueue}
                style={{maxWidth:"min(100%, 290px)"}} onChange={e=>setFileQueue(e.target.value)}>
                <option value="">Toutes les files</option>
                {queues.map(label=><option key={label} value={label}>{label}</option>)}
              </select>}
              <span className="queue-count">{filtered.length} / {visible.length}</span>
              <button className="btn btn-icon" title="Mettre en pause les transferts visibles" disabled={working || !filtered.some(pausable)}
                onClick={() => changeVisible(true)}><Pause size={15}/></button>
              <button className="btn btn-icon" title="Reprendre les fichiers visibles en pause" disabled={working || !filtered.some(t => t.stage === "paused")}
                onClick={() => changeVisible(false)}><Play size={15}/></button>
              {isDesktopApp() && <button className="btn btn-icon" title="Suivi flottant des transferts"
                onClick={() => api.showMonitor().catch(() => setQueueError("Impossible d’ouvrir le suivi."))}>
                <PictureInPicture2 size={16}/></button>}
              <button className="btn btn-icon" title="Liste compacte" aria-pressed={compact}
                onClick={() => setCompact(!compact)}><ListFilter size={15}/></button>
            </div>
          )}
          {queueError && <div role="alert" className="error-box">{queueError}</div>}
          {filtered.length === 0 && (query || selectedQueue || status !== "all") ? (
            <div className="empty-state"><h1>Aucun résultat</h1>
              <button className="btn" onClick={() => {setQuery(""); setFileQueue(""); setStatus("all");setCategory("all");}}>Tout afficher</button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="empty-state">
              <img src="/nod.png" className="empty-logo" alt="" />
              <h1>{category === "all" ? "Prêt à télécharger" : "Aucun fichier dans cette catégorie"}</h1>
              <p>Ajoutez un lien ou lancez un téléchargement depuis l’extension NOD dans Firefox.</p>
              <button className="btn btn-primary" onClick={() => setWorkflow({ step: "select", taskId: null })}>
                <Plus size={16} /> Ajouter une URL
              </button>
            </div>
          ) : (
            <table className="dl-table">
              <thead>
                <tr>
                  <th>Fichier</th>
                  <th>Taille</th>
                  <th>Progression</th>
                  <th>Vitesse</th>
                  <th>Temps restant</th>
                  <th>État</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((t) => {
                  const pct =
                    t.stage === "completed"
                      ? 100
                      : t.total_bytes && t.total_bytes > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (t.downloaded_bytes / t.total_bytes) * 100
                            )
                          )
                        : 0;
                  const isRunning = ![
                    "completed",
                    "paused",
                    "scheduled",
                    "failed",
                    "canceled",
                  ].includes(t.stage);

                  return (
                    <tr
                      key={t.id}
                      style={{ cursor: "pointer" }}
                      onClick={() =>
                        setWorkflow({
                          step: t.stage === "completed" ? "complete" : "progress",
                          taskId: t.id,
                        })
                      }
                    >
                      <td className="filename-cell">
                        <div className="filename-main" title={t.filename}>
                          {t.priority && <span title="Prioritaire" className="priority-mark"><ArrowUp size={13}/></span>}
                          {t.filename}
                        </div>
                        <div className="filename-sub" title={t.url.split("?")[0]}>
                          {t.stage === "scheduled" && t.scheduled_at
                            ? "Départ le " + new Date(t.scheduled_at).toLocaleString("fr-FR")
                            : t.error || (t.window ? queueLabel(t) : t.url.split("?")[0])}
                        </div>
                      </td>
                      <td>{formatBytes(t.total_bytes ?? t.downloaded_bytes)}</td>
                      <td>
                        <div className="progress-wrap">
                          <div
                            className={`progress-bar ${
                              t.stage === "completed"
                                ? "done"
                                : t.stage === "failed"
                                  ? "failed"
                                  : t.stage === "paused"
                                    ? "paused"
                                    : ""
                            }`}
                          >
                            <div
                              className={`progress-fill ${
                                t.stage === "completed"
                                  ? "done"
                                  : t.stage === "failed"
                                    ? "failed"
                                    : t.stage === "paused"
                                      ? "paused"
                                      : ""
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {pct}% ({formatBytes(t.downloaded_bytes)})
                          </div>
                        </div>
                      </td>
                      <td>
                        {t.speed_bps > 0 ? `${formatBytes(t.speed_bps)}/s` : "—"}
                      </td>
                      <td>{formatEta(t.eta_seconds)}</td>
                      <td>
                        <span className={`stage-pill ${stageClass(t.stage)}`}>
                          {stageLabel(t.stage)}
                        </span>
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row" style={{ gap: 6 }}>
                          {isRunning || (t.window && t.stage === "scheduled") ? (
                            <button
                              className="btn btn-icon"
                              title="Pause"
                              onClick={() => api.pauseDownload(t.id)}
                            >
                              <Pause size={14} />
                            </button>
                          ) : t.stage === "paused" ||
                            t.stage === "scheduled" ||
                            t.stage === "failed" ? (
                            <button
                              className="btn btn-icon"
                              title={
                                t.needs_refresh
                                  ? "Rafraîchir le lien (rouvre la page d'origine si besoin)"
                                  : "Démarrer / Reprendre"
                              }
                              onClick={() =>
                                t.needs_refresh
                                  ? api.refreshLink(t.id)
                                  : api.resumeDownload(t.id)
                              }
                            >
                              <Play size={14} />
                            </button>
                          ) : null}
                          <button
                            className="btn btn-icon"
                            title="Supprimer"
                            onClick={() => api.removeDownload(t.id)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </main>
      </div>

      <BandwidthChart
        samples={speedHistory}
        currentBps={speedHistory[speedHistory.length - 1] ?? 0}
      />
      </>
      )}

      <footer className="statusbar">
        <div title={bridgeStatus}>
          {backendOnline
            ? `NOD 0.3.6 · ${bridgeStatus || "Moteur prêt"} · ${config?.download_dir ?? "—"}`
            : "NOD est hors ligne. Ouvrez l’application pour vous connecter."}
        </div>
        <div className="tool-pills">
          <span
            className={tools?.yt_dlp_available ? "tool-ok" : "tool-missing"}
            title={tools?.yt_dlp_resolved_path ?? "Installez yt-dlp (winget install yt-dlp.yt-dlp) ou indiquez son chemin dans les paramètres"}
          >
            yt-dlp: {tools?.yt_dlp_available ? `OK${tools?.yt_dlp_version ? ` (${tools.yt_dlp_version})` : ""}` : "non détecté"}
          </span>
          <span
            className={tools?.ffmpeg_available ? "tool-ok" : "tool-missing"}
            title={tools?.ffmpeg_resolved_path ?? "Installez FFmpeg (winget install Gyan.FFmpeg) ou indiquez son chemin dans les paramètres"}
          >
            FFmpeg: {tools?.ffmpeg_available ? "OK" : "non détecté"}
          </span>
        </div>
      </footer>

      {workflow && (
        <DownloadWorkflowModal
          initialStep={workflow.step}
          initialTaskId={workflow.taskId}
          initialIntercept={workflow.intercept}
          defaultDownloadDir={config?.download_dir ?? "./NOD"}
          defaultSegments={config?.default_segments ?? 8}
          onClose={() => setWorkflow(null)}
          onTasksChanged={refresh}
        />
      )}

      {showBatch && (
        <BatchDownloadModal
          defaultDownloadDir={config?.download_dir ?? "./NOD"}
          defaultSegments={config?.default_segments ?? 8}
          onClose={() => setShowBatch(false)}
          onBatchStarted={refresh}
        />
      )}

      {showVault && (
        <PrivateVaultModal
          privateIds={privateIds}
          tasks={tasks}
          onTogglePrivate={togglePrivate}
          onClose={() => setShowVault(false)}
        />
      )}

      {showSettings && (
        <SettingsModal
          onClose={() => setShowSettings(false)}
          onSaved={(newTools, newCfg) => {
            setTools(newTools);
            setConfig(newCfg);
          }}
        />
      )}
    </div>
  );
}

export default App;
