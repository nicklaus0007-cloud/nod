import React, { useEffect, useState } from "react";
import {
  X,
  Search,
  Play,
  Pause,
  CheckCircle2,
  FolderOpen,
  Copy,
  Film,
  File,
  ArrowRight,
  Clock,
} from "lucide-react";
import { api } from "../api";
import { STAGES, percent, queueText } from "../format";
import type { DownloadTask, PendingIntercept, ProbeResult, WeeklyWindow } from "../types";
import { ExtrasPicker, NO_EXTRAS, TorrentFiles, type Extras } from "./options";

export type WorkflowStep = "select" | "confirm" | "progress" | "complete";

interface Props {
  initialStep?: WorkflowStep;
  initialTaskId?: string | null;
  initialIntercept?: PendingIntercept | null;
  initialUrl?: string;
  /** Ouvre le choix des vidéos d'une playlist ou d'une chaîne. */
  onCollect?: (url: string) => void;
  defaultDownloadDir: string;
  defaultSegments: number;
  queues?: WeeklyWindow[];
  /** Reçoit le téléchargement lancé : la fenêtre se ferme aussitôt. */
  onStarted?: (task: DownloadTask) => void;
  onClose: () => void;
  onTasksChanged: () => void;
}

function formatBytes(bytes?: number | null): string {
  if (bytes == null) return "Inconnue";
  if (bytes === 0) return "0 o";
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function formatEta(sec?: number | null): string {
  if (sec == null) return "—";
  if (sec === 0) return "0 sec";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} min ${s} sec` : `${s} sec`;
}

/** Playlist, chaîne ou vidéo lue depuis une playlist. */
const isPlaylist = (url: string) =>
  /[?&]list=|\/playlist\b|youtube\.com\/(@|channel\/|c\/|user\/)|soundcloud\.com\/[^/]+\/sets\//i.test(url);

export const DownloadWorkflowModal: React.FC<Props> = ({
  initialStep = "select",
  initialTaskId = null,
  initialIntercept = null,
  initialUrl = "",
  onCollect,
  defaultDownloadDir,
  defaultSegments,
  queues = [],
  onStarted,
  onClose,
  onTasksChanged,
}) => {
  const [step, setStep] = useState<WorkflowStep>(initialStep);
  const [url, setUrl] = useState(initialIntercept?.url ?? initialUrl);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(
    initialIntercept?.probe ?? null
  );

  // Step 1/2 selection state
  const [filename, setFilename] = useState(
    initialIntercept?.filename ?? initialIntercept?.probe?.filename ?? ""
  );
  const [outputDir, setOutputDir] = useState(defaultDownloadDir);
  const [selectedFormat, setSelectedFormat] = useState(
    initialIntercept?.format_id ?? ""
  );
  const [targetContainer, setTargetContainer] = useState(
    initialIntercept?.target_container ?? "mp4"
  );
  const [segments, setSegments] = useState(defaultSegments);
  const [extras, setExtras] = useState<Extras>(NO_EXTRAS);
  const [torrentFiles, setTorrentFiles] = useState<Set<number>>(new Set());
  const [priority, setPriority] = useState(false);
  const [showSchedule, setShowSchedule] = useState(false);
  const [scheduledAt, setScheduledAt] = useState("");
  const [queue, setQueue] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Step 3/4 active task tracking
  const [taskId, setTaskId] = useState<string | null>(initialTaskId);
  const [task, setTask] = useState<DownloadTask | null>(null);
  const [showDetails, setShowDetails] = useState(true);
  const [copied, setCopied] = useState(false);
  const [expectedSha256, setExpectedSha256] = useState("");

  // Poll active task during Step 3 (progress) and Step 4 (complete)
  useEffect(() => {
    if (!taskId || (step !== "progress" && step !== "complete")) return;
    let active = true;

    const poll = async () => {
      try {
        const list = await api.listDownloads();
        if (!active) return;
        const found = list.find((t) => t.id === taskId) || null;
        if (found) {
          setTask(found);
          if (step === "progress" && found.stage === "completed") {
            // Transition Step 3 -> Step 4 automatically!
            setStep("complete");
          }
        }
      } catch {
        // ignore transient poll error
      }
    };

    poll();
    const timer = setInterval(poll, 300);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId, step]);

  // Cette fenêtre annonce la fin du fichier : pas de seconde fenêtre.
  useEffect(() => {
    if (!taskId) return;
    void api.followTask(taskId).catch(() => {});
    return () => void api.followTask(null).catch(() => {});
  }, [taskId]);

  // Step 1: Probe URL
  const handleProbe = async () => {
    if (!url.trim()) return;
    setError(null);
    setProbing(true);
    try {
      const res = await api.probeUrl(url.trim());
      setProbe(res);
      setFilename(res.filename);
      if (res.formats.length > 0) {
        setSelectedFormat(res.formats[0].format_id);
        setTargetContainer(res.formats[0].ext || "mp4");
      }
      // For standard files, transition immediately to Step 2 ("Info sur fichier téléchargé")
      setTorrentFiles(new Set((res.files ?? []).map((f) => f.index)));
      if (res.content_type !== "streaming_video") {
        setStep("confirm");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  // Lien déposé dans la fenêtre : analyse immédiate.
  useEffect(() => {
    if (initialUrl && !initialIntercept) void handleProbe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Step 1 -> Step 2 for streaming video quality selection
  const handleSelectQualityAndNext = (formatId: string, ext: string) => {
    setSelectedFormat(formatId);
    setTargetContainer(ext || "mp4");
    setStep("confirm");
  };

  // Step 2 ("Info sur fichier téléchargé") -> Step 3 ("Progression")
  const handleStartDownload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setError(null);
    setStarting(true);
    try {
      if (showSchedule && !(Date.parse(scheduledAt) > Date.now())) {
        throw new Error("Choisissez une date de départ future.");
      }
      const created = await api.startDownload({
        url: url.trim(),
        priority,
        window: showSchedule ? undefined : queues.find((q) => q.name === queue),
        page_url: initialIntercept?.page_url ?? undefined,
        filename: filename.trim() || undefined,
        output_dir: outputDir.trim() || undefined,
        segments,
        format_id:
          probe?.content_type === "streaming_video" ? selectedFormat : undefined,
        target_container:
          probe?.content_type === "streaming_video" ? targetContainer : undefined,
        referrer: initialIntercept?.referrer ?? undefined,
        user_agent: initialIntercept?.user_agent ?? undefined,
        cookies: initialIntercept?.cookies ?? undefined,
        ...(probe?.content_type === "streaming_video" ? extras : {}),
        torrent_files: probe?.content_type === "torrent" ? [...torrentFiles] : undefined,
        scheduled_at:
          showSchedule && scheduledAt
            ? new Date(scheduledAt).toISOString()
            : undefined,
      });
      onTasksChanged();
      if (onStarted) {
        onStarted(created);
        onClose();
        return;
      }
      setTaskId(created.id);
      setTask(created);

      if (created.stage === "scheduled") {
        onClose();
      } else {
        // Close Step 2 and open Step 3 ("Progression du téléchargement")
        setStep("progress");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const pct = Math.round((task && percent(task)) ?? 0);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        style={{ width: step === "progress" ? 640 : 560 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* STEP 1: Sélection URL & Définition (e.g. 720p, 1080p...) */}
        {step === "select" && (
          <>
            <div className="modal-header">
              <span>1. Sélection du média / URL</span>
              <button type="button" className="btn btn-icon" onClick={onClose}>
                <X size={16} />
              </button>
            </div>

            <div className="field">
              <label>URL (Fichier, YouTube, Streaming HLS/m3u8...)</label>
              <div className="row">
                <input
                  className="input"
                  type="url"
                  placeholder="https://..."
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  autoFocus
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleProbe}
                  disabled={probing || !url.trim()}
                >
                  <Search size={14} />
                  {probing ? "Analyse..." : "Analyser"}
                </button>
              </div>
            </div>
            {onCollect && isPlaylist(url) && (
              <button type="button" className="btn" onClick={() => onCollect(url.trim())}>
                Choisir dans toute la playlist ou la chaîne…
              </button>
            )}
            {probing && url.trim().startsWith("magnet:") && (
              <small>Recherche du torrent auprès des autres utilisateurs. Cela peut prendre deux minutes.</small>
            )}

            {probe && probe.content_type === "streaming_video" && (
              <div className="field">
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Film size={14} color="var(--accent)" />
                  Choisissez la définition / qualité pour continuer :
                </label>
                <div
                  style={{
                    maxHeight: 220,
                    overflowY: "auto",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: 4,
                    background: "var(--bg)",
                    borderRadius: 8,
                    border: "1px solid var(--border)",
                  }}
                >
                  {probe.formats.map((f) => (
                    <button
                      key={f.ext + f.format_id}
                      type="button"
                      className="btn"
                      style={{ justifyContent: "space-between" }}
                      onClick={() =>
                        handleSelectQualityAndNext(f.format_id, f.ext)
                      }
                    >
                      <span>{f.label}</span>
                      <ArrowRight size={14} color="var(--accent)" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {error && <div className="error-box">{error}</div>}

            <div className="row" style={{ justifyContent: "space-between" }}>
              <button type="button" className="btn" onClick={onClose}>
                Annuler
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!url.trim()}
                onClick={() => {
                  if (!filename) setFilename("download");
                  setStep("confirm");
                }}
              >
                Suivant <ArrowRight size={14} />
              </button>
            </div>
          </>
        )}

        {/* STEP 2: Info sur fichier téléchargé (Démarrer / Enregistrer sous / Connexions) */}
        {step === "confirm" && (
          <form
            onSubmit={handleStartDownload}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div className="modal-header">
              <span>2. Info sur fichier téléchargé</span>
              <button type="button" className="btn btn-icon" onClick={onClose}>
                <X size={16} />
              </button>
            </div>

            <div className="field">
              <label>URL</label>
              <input className="input" value={url} readOnly />
            </div>

            <div className="row">
              <div className="field" style={{ flex: 2 }}>
                <label>Enregistrer dans le dossier</label>
                <input
                  className="input"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>Taille estimée</label>
                <div
                  className="input"
                  style={{ display: "flex", alignItems: "center", gap: 6 }}
                >
                  <File size={14} color="var(--accent)" />
                  <span>{formatBytes(probe?.total_bytes)}</span>
                </div>
              </div>
            </div>

            <div className="row">
              <div className="field" style={{ flex: 2 }}>
                <label>Nom du fichier</label>
                <input
                  className="input"
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  required
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>Connexions HTTP maximum</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={32}
                  value={segments}
                  onChange={(e) => setSegments(Number(e.target.value) || 8)}
                />
              </div>
            </div>

            {probe?.content_type === "streaming_video" && (
              <ExtrasPicker value={extras} onChange={setExtras}
                audio={["mp3", "m4a", "opus", "flac"].includes(targetContainer)} />
            )}
            {probe?.content_type === "torrent" && probe.files && (
              <TorrentFiles files={probe.files} selected={torrentFiles} onChange={setTorrentFiles} />
            )}

            <label className="priority-line">
              <input type="checkbox" checked={priority} onChange={e => setPriority(e.target.checked)} />
              Prioritaire dans la file d’attente
            </label>
            {!showSchedule && queues.length > 0 && (
              <div className="field">
                <label htmlFor="workflow-queue">File</label>
                <select id="workflow-queue" className="input" value={queue} onChange={(e) => setQueue(e.target.value)}>
                  <option value="">Principale, dès que possible</option>
                  {queues.map((q) => <option key={q.name} value={q.name}>{q.name} ({queueText(q)})</option>)}
                </select>
              </div>
            )}
            {showSchedule && (
              <div className="field">
                <label>Planifier pour plus tard</label>
                <input
                  className="input"
                  type="datetime-local"
                  required value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                />
              </div>
            )}

            {error && <div className="error-box">{error}</div>}

            <div className="row" style={{ justifyContent: "space-between" }}>
              <button
                type="button"
                className="btn"
                onClick={() => setShowSchedule((v) => !v)}
              >
                <Clock size={14} />
                {showSchedule ? "Maintenant" : "Plus tard"}
              </button>

              <div className="row">
                <button type="button" className="btn" onClick={onClose}>
                  Annuler
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={starting}
                >
                  <Play size={14} />
                  {starting ? "Démarrage..." : "Démarrer"}
                </button>
              </div>
            </div>
          </form>
        )}

        {/* STEP 3: Progression du téléchargement (IDM-style per-segment view) */}
        {step === "progress" && task && (
          <>
            <div className="modal-header">
              <span>
                {pct}% — {task.filename}
              </span>
              <button type="button" className="btn btn-icon" onClick={onClose}>
                <X size={16} />
              </button>
            </div>

            <div
              style={{
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 12,
                fontSize: 12,
                display: "grid",
                gridTemplateColumns: "140px 1fr",
                gap: "6px 12px",
              }}
            >
              <span style={{ color: "var(--text-muted)" }}>URL</span>
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={task.url}
              >
                {task.url}
              </span>

              <span style={{ color: "var(--text-muted)" }}>État</span>
              <span style={{ color: "var(--accent)", fontWeight: 600 }}>
                {task.stage === "failed" ? `Erreur : ${task.error ?? ""}` : STAGES[task.stage]}
              </span>

              <span style={{ color: "var(--text-muted)" }}>Taille du fichier</span>
              <span>{formatBytes(task.total_bytes)}</span>

              <span style={{ color: "var(--text-muted)" }}>Téléchargés</span>
              <span>
                {formatBytes(task.downloaded_bytes)} ({pct} %)
              </span>

              <span style={{ color: "var(--text-muted)" }}>Vitesse (bande passante)</span>
              <span style={{ color: "var(--success)", fontWeight: 600 }}>
                {task.speed_bps > 0 ? `${formatBytes(task.speed_bps)}/s` : "—"}
              </span>

              <span style={{ color: "var(--text-muted)" }}>Temps restant</span>
              <span>{formatEta(task.eta_seconds)}</span>

              <span style={{ color: "var(--text-muted)" }}>Reprise supportée</span>
              <span>{task.supports_ranges ? "Oui" : "Non"}</span>
            </div>

            <div className="progress-bar" style={{ height: 12 }}>
              <div
                className={`progress-fill ${
                  task.stage === "failed" ? "failed" : ""
                }`}
                style={{ width: `${pct}%` }}
              />
            </div>

            <div className="row" style={{ justifyContent: "space-between" }}>
              <button
                type="button"
                className="btn"
                onClick={() => setShowDetails((v) => !v)}
              >
                {showDetails ? "<< Masquer détails" : "Détails >>"}
              </button>

              <div className="row">
                {task.stage === "paused" || task.stage === "failed" ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => api.resumeDownload(task.id)}
                  >
                    <Play size={14} /> Reprendre
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => api.pauseDownload(task.id)}
                  >
                    <Pause size={14} /> Pause
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    await api.trashDownload(task.id).catch(() => {});
                    onTasksChanged();
                    onClose();
                  }}
                >
                  Annuler
                </button>
              </div>
            </div>

            {showDetails && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 11, color: "var(--text-muted)", textAlign: "center" }}>
                  {task.segment_progress.length} blocs · {task.segments} connexions maximum
                </div>

                {/* Multi-segment visual bar */}
                <div
                  style={{
                    display: "flex",
                    gap: 2,
                    height: 12,
                    background: "var(--bg)",
                    padding: 2,
                    borderRadius: 4,
                    border: "1px solid var(--border)",
                  }}
                >
                  {(task.segment_progress.length > 0
                    ? task.segment_progress
                    : Array.from({ length: task.segments }, (_, i) => ({
                        index: i + 1,
                        start: 0,
                        end: 1,
                        downloaded: 0,
                        status: "En attente",
                      }))
                  ).map((seg) => {
                    const segTotal = Math.max(1, seg.end - seg.start + 1);
                    const segPct = Math.min(
                      100,
                      Math.round((seg.downloaded / segTotal) * 100)
                    );
                    return (
                      <div
                        key={seg.index}
                        style={{
                          flex: 1,
                          background: "var(--bg-hover)",
                          borderRadius: 2,
                          overflow: "hidden",
                        }}
                        title={`Connexion ${seg.index}: ${segPct}%`}
                      >
                        <div
                          style={{
                            width: `${segPct}%`,
                            height: "100%",
                            background: "var(--accent)",
                          }}
                        />
                      </div>
                    );
                  })}
                </div>

                {/* Per-connection table */}
                {task.segment_progress.length > 0 && (
                  <div
                    style={{
                      maxHeight: 140,
                      overflowY: "auto",
                      border: "1px solid var(--border)",
                      borderRadius: 6,
                      background: "var(--bg)",
                    }}
                  >
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        fontSize: 11,
                      }}
                    >
                      <thead>
                        <tr style={{ color: "var(--text-muted)", textAlign: "left" }}>
                          <th style={{ padding: "5px 8px" }}>N.</th>
                          <th style={{ padding: "5px 8px" }}>Téléchargés</th>
                          <th style={{ padding: "5px 8px" }}>Info</th>
                        </tr>
                      </thead>
                      <tbody>
                        {task.segment_progress.map((seg) => (
                          <tr
                            key={seg.index}
                            style={{ borderTop: "1px solid var(--bg-hover)" }}
                          >
                            <td style={{ padding: "4px 8px" }}>{seg.index}</td>
                            <td style={{ padding: "4px 8px" }}>
                              {formatBytes(seg.downloaded)}
                            </td>
                            <td style={{ padding: "4px 8px", color: "var(--accent)" }}>
                              {seg.status}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* STEP 4: Téléchargement terminé */}
        {step === "complete" && task && (
          <>
            <div className="modal-header">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <CheckCircle2 size={18} color="var(--success)" />
                Téléchargement terminé
              </span>
              <button type="button" className="btn btn-icon" onClick={onClose}>
                <X size={16} />
              </button>
            </div>

            <div style={{ fontSize: 13, color: "var(--text)" }}>
              Téléchargés :{" "}
              <strong>{formatBytes(task.downloaded_bytes)}</strong> (
              {task.downloaded_bytes.toLocaleString("fr-FR")} octets)
            </div>

            <div className="field">
              <label>Adresse</label>
              <input className="input" value={task.url} readOnly />
            </div>

            <div className="field">
              <label>Fichier enregistré sous</label>
              <div className="row">
                <FolderOpen size={16} color="var(--cat-folder)" />
                <input className="input" value={task.output_path} readOnly />
              </div>
            </div>

            {task.sha256 && (
              <div className="field">
                <label>Empreinte SHA-256 du fichier</label>
                <input
                  className="input"
                  style={{ fontFamily: "monospace", fontSize: 11 }}
                  value={task.sha256}
                  readOnly
                />
                <input
                  className="input"
                  style={{ fontFamily: "monospace", fontSize: 11 }}
                  placeholder="Vérifier : collez ici le SHA-256 attendu..."
                  value={expectedSha256}
                  onChange={(e) => setExpectedSha256(e.target.value.trim())}
                />
                {expectedSha256 && (
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color:
                        expectedSha256.toLowerCase() === task.sha256.toLowerCase()
                          ? "var(--success)"
                          : "var(--danger)",
                    }}
                  >
                    {expectedSha256.toLowerCase() === task.sha256.toLowerCase()
                      ? "✓ Intégrité vérifiée : le hash SHA-256 est identique"
                      : "✗ Attention : le hash SHA-256 ne correspond pas"}
                  </div>
                )}
              </div>
            )}

            <div className="row" style={{ justifyContent: "space-between" }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  navigator.clipboard?.writeText(task.output_path);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                <Copy size={14} />
                {copied ? "Chemin copié !" : "Copier le chemin"}
              </button>
              <div className="row">
                <button type="button" className="btn" onClick={() => api.revealPath(task.output_path).catch((e) => setError(String(e)))}>
                  <FolderOpen size={14} /> Ouvrir le dossier
                </button>
                <button type="button" className="btn btn-primary" onClick={() => api.openPath(task.output_path).catch((e) => setError(String(e)))}>
                  Ouvrir
                </button>
              </div>
            </div>
            {error && <div className="error-box">{error}</div>}
          </>
        )}
      </div>
    </div>
  );
};
