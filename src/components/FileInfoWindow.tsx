import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  File as FileIcon,
  FileArchive,
  FileText,
  Film,
  FolderOpen,
  Music,
  Package,
  XCircle,
} from "lucide-react";
import { api } from "../api";
import type {
  DownloadTask,
  FileCategory,
  OpenDmConfig,
  PendingIntercept,
} from "../types";
import { ExtrasPicker, NO_EXTRAS, TorrentFiles, type Extras } from "./options";

/**
 * Fenêtre autonome « Info sur le fichier téléchargé » (façon IDM).
 * Elle s'ouvre au premier plan dès qu'un téléchargement est capturé dans le navigateur,
 * puis se transforme en fenêtre de progression, puis en « Téléchargement terminé ».
 */

type Phase = "loading" | "info" | "progress" | "complete" | "failed";

type Cat = Exclude<FileCategory, "all">;

const CATEGORIES: { value: Cat; label: string }[] = [
  { value: "videos", label: "Vidéos" },
  { value: "music", label: "Musique" },
  { value: "documents", label: "Documents" },
  { value: "compressed", label: "Compressés" },
  { value: "programs", label: "Programmes" },
  { value: "other", label: "Général" },
];

const EXT_CAT: Record<string, Cat> = Object.fromEntries([
  ...["mp4", "mkv", "webm", "avi", "mov", "flv", "ts", "m4v", "wmv", "3gp"].map((e) => [e, "videos"]),
  ...["mp3", "m4a", "aac", "flac", "ogg", "wav", "opus", "wma"].map((e) => [e, "music"]),
  ...["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "odt", "epub"].map((e) => [e, "documents"]),
  ...["zip", "rar", "7z", "tar", "gz", "xz", "bz2", "zst", "iso"].map((e) => [e, "compressed"]),
  ...["exe", "msi", "dmg", "pkg", "deb", "rpm", "appimage", "apk"].map((e) => [e, "programs"]),
]) as Record<string, Cat>;

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

function withExt(name: string, ext?: string | null): string {
  if (!ext) return name;
  const i = name.lastIndexOf(".");
  const base = i > 0 ? name.slice(0, i) : name;
  return `${base}.${ext}`;
}

function sep(dir: string): string {
  return dir.includes("\\") ? "\\" : "/";
}

function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const s = sep(dir);
  return dir.endsWith(s) ? dir + name : dir + s + name;
}

function splitPath(full: string): { dir: string; name: string } {
  const i = Math.max(full.lastIndexOf("\\"), full.lastIndexOf("/"));
  if (i < 0) return { dir: "", name: full };
  return { dir: full.slice(0, i), name: full.slice(i + 1) };
}

function formatBytes(bytes?: number | null): string {
  if (bytes == null) return "Inconnue";
  if (bytes === 0) return "0 o";
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function formatEta(sec?: number | null): string {
  if (sec == null) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} h ${m} min`;
  return m > 0 ? `${m} min ${s} s` : `${s} s`;
}

const STAGE_LABEL: Record<string, string> = {
  initializing: "Initialisation…",
  intercepted: "Capturé",
  queued: "En file d'attente…",
  scheduled: "Planifié",
  detecting_content: "Analyse…",
  downloading_file: "Téléchargement…",
  processing_stream: "Téléchargement du flux…",
  assembling_and_muxing: "Assemblage audio + vidéo…",
  post_processing: "Finalisation…",
  completed: "Terminé",
  paused: "En pause",
  failed: "Échec",
  canceled: "Annulé",
};

function CatIcon({ cat, size = 40 }: { cat: Cat; size?: number }) {
  const props = { size, strokeWidth: 1.5 };
  switch (cat) {
    case "videos":
      return <Film {...props} color="var(--cat-video)" />;
    case "music":
      return <Music {...props} color="var(--cat-music)" />;
    case "documents":
      return <FileText {...props} color="var(--cat-doc)" />;
    case "compressed":
      return <FileArchive {...props} color="var(--cat-archive)" />;
    case "programs":
      return <Package {...props} color="var(--cat-prog)" />;
    default:
      return <FileIcon {...props} color="var(--text-muted)" />;
  }
}

const S = {
  page: {
    height: "100vh",
    boxSizing: "border-box" as const,
    padding: "14px 16px",
    display: "flex",
    flexDirection: "column" as const,
    gap: 10,
    background: "var(--bg)",
    color: "var(--text)",
    fontSize: 13,
    overflow: "auto",
  },
  grid: {
    display: "grid",
    gridTemplateColumns: "92px 1fr",
    alignItems: "center",
    columnGap: 10,
    rowGap: 8,
  },
  label: { textAlign: "right" as const, color: "var(--text-muted)" },
  input: { width: "100%", boxSizing: "border-box" as const },
  side: {
    width: 110,
    display: "flex",
    flexDirection: "column" as const,
    alignItems: "center",
    gap: 6,
    paddingTop: 6,
    textAlign: "center" as const,
  },
  buttons: {
    display: "flex",
    flexWrap: "wrap" as const,
    justifyContent: "flex-end",
    gap: 8,
    // Toujours visibles, même si le contenu dépasse la fenêtre.
    position: "sticky" as const,
    bottom: -14,
    margin: "auto -16px -14px",
    padding: "8px 16px 14px",
    background: "var(--bg)",
  },
  kv: {
    display: "grid",
    gridTemplateColumns: "120px 1fr",
    rowGap: 4,
    columnGap: 10,
  },
  muted: { color: "var(--text-muted)" },
  ellipsis: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap" as const,
  },
};

export const FileInfoWindow: React.FC<{ interceptId: string }> = ({ interceptId }) => {
  const [phase, setPhase] = useState<Phase>("loading");
  const [intercept, setIntercept] = useState<PendingIntercept | null>(null);
  const [config, setConfig] = useState<OpenDmConfig | null>(null);
  const [category, setCategory] = useState<Cat>("other");
  const [savePath, setSavePath] = useState("");
  const [remember, setRemember] = useState(true);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [task, setTask] = useState<DownloadTask | null>(null);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const userEditedPath = useRef(false);
  const [extras, setExtras] = useState<Extras>(NO_EXTRAS);
  const [files, setFiles] = useState<Set<number>>(new Set());

  // Thème identique à la fenêtre principale.
  useEffect(() => {
    document.documentElement.setAttribute(
      "data-theme",
      localStorage.getItem("opendm-theme") || "flux"
    );
    document.documentElement.setAttribute(
      "data-mode",
      localStorage.getItem("opendm-mode") || "dark"
    );
  }, []);

  // Chargement de la capture et de la configuration.
  useEffect(() => {
    (async () => {
      try {
        const [ic, cfg] = await Promise.all([
          api.getIntercept(interceptId),
          api.getConfig(),
        ]);
        if (!ic) {
          await api.closeSelf();
          return;
        }
        setExtras({
          download_subtitles: Boolean(ic.download_subtitles),
          embed_chapters: Boolean(ic.embed_chapters),
          sponsorblock: ic.sponsorblock || undefined,
        });
        setFiles(new Set((ic.probe.files ?? []).map((f) => f.index)));
        const container = ic.target_container || undefined;
        // Firefox peut transmettre un chemin complet : on ne garde que le nom.
        const rawName = splitPath(ic.filename || ic.probe.filename || "telechargement").name;
        const name = withExt(rawName || "telechargement", container);
        const cat: Cat =
          EXT_CAT[extOf(name)] ??
          (ic.probe.content_type === "streaming_video" ? "videos" : "other");
        setIntercept(ic);
        setConfig(cfg);
        setCategory(cat);
        setSavePath(joinPath(cfg.category_dirs?.[cat] || cfg.download_dir, name));
        setPhase("info");
        // Lien magnet : son contenu est demandé aux autres utilisateurs du torrent.
        if (ic.probe.content_type === "torrent" && !ic.probe.files?.length) {
          try {
            const probe = await api.probeUrl(ic.url);
            const all = probe.files ?? [];
            const main = all.reduce((a, b) => (b.size > a.size ? b : a), all[0]);
            const kind: Cat = EXT_CAT[extOf(main?.path ?? "")] ?? "other";
            setFiles(new Set(all.map((f) => f.index)));
            setIntercept({ ...ic, probe });
            setCategory(kind);
            if (!userEditedPath.current) {
              setSavePath(joinPath(cfg.category_dirs?.[kind] || cfg.download_dir, probe.filename));
            }
          } catch (e) {
            setError(String(e));
          }
        }
      } catch (e) {
        setError(String(e));
        setPhase("failed");
      }
    })();
  }, [interceptId]);

  // Changement de catégorie : on bascule sur son dossier mémorisé.
  const onCategoryChange = (cat: Cat) => {
    setCategory(cat);
    if (!config) return;
    const { name } = splitPath(savePath);
    const remembered = config.category_dirs?.[cat];
    if (remembered || !userEditedPath.current) {
      setSavePath(joinPath(remembered || config.download_dir, name));
    }
  };

  const browse = async () => {
    const { dir, name } = splitPath(savePath);
    const picked = await api.pickFolder(dir || config?.download_dir);
    if (picked) {
      userEditedPath.current = true;
      setSavePath(joinPath(picked, name));
    }
  };

  const selectedFormat = useMemo(() => {
    if (!intercept?.format_id) return null;
    const same = intercept.probe.formats.filter((f) => f.format_id === intercept.format_id);
    return same.find((f) => f.ext === intercept.target_container) ?? same[0] ?? null;
  }, [intercept]);

  const estimatedSize = selectedFormat?.filesize_approx ?? intercept?.probe.total_bytes ?? null;
  const torrent = intercept?.probe.content_type === "torrent";
  const searching = Boolean(torrent && !intercept?.probe.files?.length);
  const qualityLabel = selectedFormat?.label?.replace(/\s*\(~[^)]*\)\s*$/, "") ?? null;

  const start = async (later: boolean) => {
    if (!intercept || !config) return;
    const { dir, name } = splitPath(savePath.trim());
    if (!dir || !name) {
      setError("Indiquez un dossier et un nom de fichier.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (remember && config.category_dirs?.[category] !== dir) {
        const next = {
          ...config,
          category_dirs: { ...(config.category_dirs || {}), [category]: dir },
        };
        await api.updateConfig(next);
        setConfig(next);
      }
      const created = await api.startDownload({
        // Un torrent est déjà analysé : son lien magnet suffit.
        url: torrent ? intercept.probe.url : intercept.url,
        filename: name,
        output_dir: dir,
        format_id: intercept.format_id ?? undefined,
        target_container: intercept.target_container ?? undefined,
        referrer: intercept.referrer ?? undefined,
        user_agent: intercept.user_agent ?? undefined,
        cookies: intercept.cookies ?? undefined,
        page_url: intercept.page_url ?? undefined,
        start_paused: later,
        ...(intercept.probe.content_type === "streaming_video" ? extras : {}),
        torrent_files: torrent ? [...files] : undefined,
      });
      api.forgetIntercept(interceptId).catch(() => {});
      if (later) {
        await api.closeSelf();
        return;
      }
      setTask(created);
      setPhase("progress");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    api.forgetIntercept(interceptId).catch(() => {});
    await api.closeSelf();
  };

  // Suivi de la tâche pendant la progression.
  useEffect(() => {
    if (!task || (phase !== "progress" && phase !== "complete" && phase !== "failed")) return;
    let alive = true;
    const poll = async () => {
      try {
        const list = await api.listDownloads();
        const t = list.find((x) => x.id === task.id);
        if (!alive || !t) return;
        setTask(t);
        if (phase === "failed") {
          // Lien rafraîchi (automatiquement ou par l'extension) : retour à la progression.
          if (t.stage !== "failed" && t.stage !== "canceled") {
            setError(null);
            setPhase(t.stage === "completed" ? "complete" : "progress");
          }
          return;
        }
        if (phase === "progress") {
          if (t.stage === "completed") setPhase("complete");
          else if (t.stage === "failed" || t.stage === "canceled") {
            setError(t.error || STAGE_LABEL[t.stage]);
            setPhase("failed");
          }
        }
      } catch {
        /* réessai au prochain tour */
      }
    };
    poll();
    const timer = setInterval(poll, 400);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [task?.id, phase]);

  // ---------- Affichage ----------

  if (phase === "loading") {
    return (
      <div style={{ ...S.page, justifyContent: "center", alignItems: "center" }}>
        <span style={S.muted}>Préparation…</span>
      </div>
    );
  }

  if (phase === "failed") {
    return (
      <div style={S.page}>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <XCircle size={36} color="var(--danger)" />
          <div style={{ fontSize: 15, fontWeight: 600 }}>Le téléchargement a échoué</div>
        </div>
        <div className="error-box" style={{ maxHeight: 110, overflow: "auto" }}>
          {error}
        </div>
        {task?.needs_refresh && (
          <div style={{ ...S.muted, lineHeight: 1.45 }}>
            {refreshNote ||
              "Le lien a expiré. NOD rouvre la page d'origine : relancez-y la lecture de la vidéo, le téléchargement reprendra tout seul."}
          </div>
        )}
        <div style={S.buttons}>
          {task?.needs_refresh && (
            <button
              className="btn"
              onClick={async () => {
                try {
                  const r = await api.refreshLink(task.id);
                  setRefreshNote(
                    r === "opened"
                      ? "Page d'origine ouverte dans le navigateur : relancez-y la lecture, le téléchargement reprendra tout seul."
                      : "Nouvel essai en cours…"
                  );
                } catch (e) {
                  setRefreshNote(String(e));
                }
              }}
            >
              Rafraîchir le lien
            </button>
          )}
          {task && (
            <button
              className="btn"
              onClick={async () => {
                try {
                  const t = await api.resumeDownload(task.id);
                  setTask(t);
                  setError(null);
                  setPhase("progress");
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              Réessayer
            </button>
          )}
          <button className="btn btn-primary" onClick={() => api.closeSelf()}>
            Fermer
          </button>
        </div>
      </div>
    );
  }

  if (phase === "info" && intercept) {
    return (
      <form
        style={S.page}
        onSubmit={(e) => {
          e.preventDefault();
          start(false);
        }}
      >
        <div style={{ display: "flex", gap: 12, flex: "1 0 auto" }}>
          <div style={{ ...S.grid, flex: 1, alignContent: "start" }}>
            <label style={S.label}>URL</label>
            <input className="input" style={S.input} value={intercept.url} readOnly title={intercept.url} />

            <label style={S.label}>Catégorie</label>
            <select
              className="input"
              style={S.input}
              value={category}
              onChange={(e) => onCategoryChange(e.target.value as Cat)}
            >
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>

            <label style={S.label}>Enregistrer sous</label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="input"
                style={S.input}
                value={savePath}
                onChange={(e) => {
                  userEditedPath.current = true;
                  setSavePath(e.target.value);
                }}
                title={savePath}
                autoFocus
              />
              <button type="button" className="btn" onClick={browse} title="Choisir le dossier">
                …
              </button>
            </div>

            <span />
            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
              />
              <span>
                Toujours utiliser ce dossier pour la catégorie «{" "}
                {CATEGORIES.find((c) => c.value === category)?.label} »
              </span>
            </label>

            {!torrent && <>
              <label style={S.label}>Description</label>
              <input
                className="input"
                style={S.input}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </>}
          </div>

          <div style={S.side}>
            <CatIcon cat={category} size={44} />
            <div style={{ fontWeight: 600 }}>{formatBytes(torrent && files.size
              ? intercept.probe.files?.reduce((sum, f) => sum + (files.has(f.index) ? f.size : 0), 0)
              : estimatedSize)}</div>
            {qualityLabel && (
              <div style={{ ...S.muted, fontSize: 11 }} title={qualityLabel}>
                {qualityLabel}
              </div>
            )}
          </div>
        </div>

        {intercept.probe.content_type === "streaming_video" && (
          <ExtrasPicker value={extras} onChange={setExtras}
            audio={["mp3", "m4a", "opus", "flac"].includes(intercept.target_container ?? "")} />
        )}
        {torrent && Boolean(intercept.probe.files?.length) && (
          <TorrentFiles files={intercept.probe.files!} selected={files} onChange={setFiles} />
        )}
        {searching && !error && (
          <small style={S.muted} role="status">
            Recherche du contenu du torrent… Cela peut prendre deux minutes.
          </small>
        )}

        {error && <div className="error-box">{error}</div>}

        <div style={S.buttons}>
          <button type="button" className="btn" disabled={busy || searching || (torrent && !files.size)} onClick={() => start(true)}>
            Télécharger plus tard
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || searching || (torrent && !files.size)}>
            {busy ? "Démarrage…" : "Démarrer le téléchargement"}
          </button>
          <button type="button" className="btn" onClick={cancel}>
            Annuler
          </button>
        </div>
      </form>
    );
  }

  if ((phase === "progress" || phase === "complete") && task) {
    const total = task.total_bytes ?? null;
    const pct =
      task.stage === "completed"
        ? 100
        : total && total > 0
          ? Math.min(100, Math.round((task.downloaded_bytes / total) * 100))
          : null;
    const { dir } = splitPath(task.output_path);

    if (phase === "complete") {
      return (
        <div style={S.page}>
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <CheckCircle2 size={36} color="var(--success)" style={{ flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 600 }}>Téléchargement terminé</div>
              <div style={{ ...S.muted, ...S.ellipsis }} title={task.filename}>
                {task.filename}
              </div>
            </div>
          </div>
          <div style={S.kv}>
            <span style={S.muted}>Adresse</span>
            <span style={S.ellipsis} title={task.url}>{task.url}</span>
            <span style={S.muted}>Taille</span>
            <span>{formatBytes(task.total_bytes ?? task.downloaded_bytes)}</span>
            <span style={S.muted}>Enregistré dans</span>
            <span style={S.ellipsis} title={task.output_path}>{dir}</span>
          </div>
          <div style={S.buttons}>
            <button className="btn btn-primary" onClick={() => api.openPath(task.output_path).catch((e) => setError(String(e)))}>
              Ouvrir
            </button>
            <button className="btn" onClick={() => api.revealPath(task.output_path).catch((e) => setError(String(e)))}>
              <FolderOpen size={14} /> Ouvrir le dossier
            </button>
            <button className="btn" onClick={() => api.closeSelf()}>
              Fermer
            </button>
          </div>
          {error && <div className="error-box">{error}</div>}
        </div>
      );
    }

    const paused = task.stage === "paused";
    return (
      <div style={S.page}>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <CatIcon cat={category} size={32} />
          <div style={{ ...S.ellipsis, fontWeight: 600, flex: 1 }} title={task.filename}>
            {pct != null ? `${pct}% ` : ""}
            {task.filename}
          </div>
        </div>
        <div style={S.kv}>
          <span style={S.muted}>Adresse</span>
          <span style={S.ellipsis} title={task.url}>{task.url}</span>
          <span style={S.muted}>Statut</span>
          <span>{STAGE_LABEL[task.stage] ?? task.stage}</span>
          <span style={S.muted}>Taille</span>
          <span>{formatBytes(total)}</span>
          <span style={S.muted}>Téléchargé</span>
          <span>
            {formatBytes(task.downloaded_bytes)}
            {pct != null ? ` (${pct} %)` : ""}
          </span>
          <span style={S.muted}>Débit</span>
          <span>{task.speed_bps ? `${formatBytes(task.speed_bps)}/s` : "—"}</span>
          <span style={S.muted}>Temps restant</span>
          <span>{formatEta(task.eta_seconds)}</span>
        </div>
        <div
          style={{
            height: 14,
            borderRadius: 4,
            background: "var(--bg-panel)",
            border: "1px solid var(--border)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              width: pct != null ? `${pct}%` : "100%",
              background: "var(--accent)",
              opacity: pct != null ? 1 : 0.35,
              transition: "width .3s",
            }}
          />
        </div>
        <div style={S.buttons}>
          <button className="btn" onClick={() => api.closeSelf()} title="Le téléchargement continue en arrière-plan">
            Masquer
          </button>
          <button
            className="btn"
            onClick={async () => {
              try {
                if (paused) setTask(await api.resumeDownload(task.id));
                else await api.pauseDownload(task.id);
              } catch (e) {
                setError(String(e));
              }
            }}
          >
            {paused ? "Reprendre" : "Pause"}
          </button>
          <button
            className="btn"
            onClick={async () => {
              await api.removeDownload(task.id).catch(() => {});
              await api.closeSelf();
            }}
          >
            Annuler
          </button>
        </div>
        {error && <div className="error-box">{error}</div>}
      </div>
    );
  }

  return null;
};
