import React, { useEffect, useMemo, useRef, useState } from "react";
import { ListPlus, Search, Square, X } from "lucide-react";
import { api } from "../api";
import type { LinkItem, PendingBatch } from "../types";
import { ExtrasPicker, NO_EXTRAS, QUALITIES, type Extras } from "./options";

export type CollectMode = "playlist" | "page" | "site";

interface Props {
  mode?: CollectMode;
  url?: string;
  /** Liste déjà relevée par l'extension. */
  batch?: PendingBatch | null;
  defaultDownloadDir: string;
  onClose: () => void;
  onStarted: () => void;
}

const MODES: { id: CollectMode; label: string; hint: string }[] = [
  { id: "playlist", label: "Playlist ou chaîne", hint: "https://www.youtube.com/playlist?list=…" },
  { id: "page", label: "Liens d’une page", hint: "https://exemple.fr/galerie" },
  { id: "site", label: "Site complet", hint: "https://exemple.fr/" },
];

const KINDS: Record<string, string> = {
  stream: "Vidéos en ligne",
  video: "Vidéos",
  audio: "Musique",
  image: "Images",
  document: "Documents",
  archive: "Archives",
  program: "Programmes",
  torrent: "Torrents",
  other: "Autres",
  page: "Pages web",
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function fileName(url: string): string {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(last) || hostOf(url);
  } catch {
    return url;
  }
}

const safe = (name: string) =>
  name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim().slice(0, 140);

function duration(seconds?: number | null): string {
  if (!seconds) return "";
  const s = Math.round(seconds);
  const parts = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  return (parts[0] ? parts : parts.slice(1)).map((n, i) => (i ? String(n).padStart(2, "0") : n)).join(":");
}

export const CollectModal: React.FC<Props> = ({
  mode: firstMode = "playlist",
  url: firstUrl = "",
  batch,
  defaultDownloadDir,
  onClose,
  onStarted,
}) => {
  const [mode, setMode] = useState<CollectMode>(batch ? (batch.kind === "links" ? "page" : "playlist") : firstMode);
  const [url, setUrl] = useState(batch?.url ?? firstUrl);
  const [title, setTitle] = useState(batch?.title ?? "");
  const [items, setItems] = useState<LinkItem[]>(batch?.items ?? []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [kinds, setKinds] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [depth, setDepth] = useState(1);
  const [maxPages, setMaxPages] = useState(50);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [quality, setQuality] = useState("best");
  const [extras, setExtras] = useState<Extras>(NO_EXTRAS);
  const [numbered, setNumbered] = useState(false);
  const [folder, setFolder] = useState(true);
  const [outputDir, setOutputDir] = useState(defaultDownloadDir);
  const [adding, setAdding] = useState(0);
  const grab = useRef<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (grab.current) api.stopGrab(grab.current).catch(() => {});
    };
  }, []);

  const search = async () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    setError("");
    setNote("");
    setItems([]);
    setSelected(new Set());
    setKinds(new Set());
    try {
      if (mode === "playlist") {
        setNote("Lecture de la liste…");
        const found = await api.collectPlaylist(url.trim());
        if (!alive.current) return;
        setTitle(found.title);
        setItems(found.items);
        setSelected(new Set(found.items.map((i) => i.url)));
        setNote(found.truncated ? "Liste limitée aux 2 000 premières vidéos." : "");
        return;
      }
      const id = await api.startGrab({
        url: url.trim(),
        depth: mode === "page" ? 0 : depth,
        max_pages: mode === "page" ? 1 : maxPages,
      });
      grab.current = id;
      while (alive.current) {
        const state = await api.grabState(id);
        if (!state) break;
        setTitle(state.title);
        setItems(state.items);
        setNote(state.done
          ? `${state.visited} page(s) visitée(s).`
          : `${state.visited} page(s) visitée(s), ${state.waiting} en attente…`);
        if (state.done) {
          if (state.error) setError(state.error);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      grab.current = null;
    } catch (e) {
      setNote("");
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // Playlist demandée depuis le navigateur : la recherche part toute seule.
  useEffect(() => {
    if (batch ? batch.kind === "playlist" : firstUrl) void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const i of items) map.set(i.kind, (map.get(i.kind) ?? 0) + 1);
    return [...map].sort((a, b) => Object.keys(KINDS).indexOf(a[0]) - Object.keys(KINDS).indexOf(b[0]));
  }, [items]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(
    () => items.filter((i) =>
      // Sans filtre, les simples pages web restent masquées.
      (kinds.size ? kinds.has(i.kind) : i.kind !== "page") &&
      (!needle || `${i.title} ${i.url}`.toLocaleLowerCase().includes(needle))),
    [items, kinds, needle]
  );
  const chosen = items.filter((i) => selected.has(i.url));
  const allVisible = visible.length > 0 && visible.every((i) => selected.has(i.url));
  const hasStreams = chosen.some((i) => i.kind === "stream");
  const format = QUALITIES.find((q) => q.id === quality) ?? QUALITIES[0];

  const toggleAll = () => {
    const next = new Set(selected);
    for (const i of visible) allVisible ? next.delete(i.url) : next.add(i.url);
    setSelected(next);
  };

  const start = async () => {
    setError("");
    const dir = outputDir.trim() || defaultDownloadDir;
    const name = safe(title);
    const target = folder && name ? `${dir.replace(/[\\/]+$/, "")}${dir.includes("\\") ? "\\" : "/"}${name}` : dir;
    const width = String(chosen.length).length;
    const site = batch ? hostOf(batch.url) : "";
    const done = new Set<string>();
    try {
      for (const [n, item] of chosen.entries()) {
        setAdding(n + 1);
        const stream = item.kind === "stream";
        const named = mode === "playlist" ? safe(item.title) : "";
        const prefix = numbered && named ? `${String(n + 1).padStart(width, "0")} - ` : "";
        await api.startDownload({
          url: item.url,
          output_dir: target,
          deferred: true,
          content_type: stream ? "streaming_video" : undefined,
          filename: stream && named ? `${prefix}${named}.${format.ext}` : undefined,
          format_id: stream ? format.format : undefined,
          target_container: stream ? format.ext : undefined,
          ...(stream ? extras : {}),
          group: title.trim() || hostOf(url) || undefined,
          thumbnail: item.thumbnail ?? undefined,
          duration_seconds: item.duration_seconds ?? undefined,
          quality: !stream ? undefined : /^\d+$/.test(quality) ? `${quality}p max` :
            ["mp3", "m4a", "opus", "flac"].includes(quality) ? "Audio" : undefined,
          ...(mode === "playlist" ? {} : { referrer: url, page_url: url }),
          user_agent: batch?.user_agent ?? undefined,
          // Les cookies de la page ne partent que vers le même site.
          cookies: site && hostOf(item.url) === site ? batch?.cookies ?? undefined : undefined,
        });
        done.add(item.url);
      }
      onStarted();
      onClose();
    } catch (e) {
      setSelected(new Set(chosen.filter((i) => !done.has(i.url)).map((i) => i.url)));
      setError(`${done.size} ajouté(s). ${e instanceof Error ? e.message : String(e)}`);
      onStarted();
    } finally {
      setAdding(0);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal batch-modal collect-modal" role="dialog" aria-label="Télécharger une liste">
        <div className="modal-header">
          <span>Playlist, page ou site</span>
          <button type="button" className="btn btn-icon" onClick={onClose} aria-label="Fermer"><X size={16} /></button>
        </div>

        <div className="tabs" role="tablist">
          {MODES.map((m) => (
            <button key={m.id} type="button" role="tab" className="btn" aria-selected={mode === m.id}
              disabled={busy || adding > 0} onClick={() => setMode(m.id)}>{m.label}</button>
          ))}
        </div>

        <form className="row" onSubmit={(e) => { e.preventDefault(); void search(); }}>
          <input className="input" type="url" required aria-label="Adresse" value={url} disabled={busy}
            placeholder={MODES.find((m) => m.id === mode)?.hint} onChange={(e) => setUrl(e.target.value)} autoFocus />
          {busy && mode !== "playlist" ? (
            <button type="button" className="btn" onClick={() => grab.current && api.stopGrab(grab.current)}>
              <Square size={13} /> Arrêter
            </button>
          ) : (
            <button type="submit" className="btn btn-primary" disabled={busy || !url.trim()}>
              <Search size={14} /> {busy ? "Recherche…" : "Chercher"}
            </button>
          )}
        </form>

        {mode === "site" && (
          <div className="row">
            <label className="inline">Profondeur
              <select className="input" value={depth} disabled={busy} onChange={(e) => setDepth(Number(e.target.value))}>
                {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} niveau{n > 1 ? "x" : ""}</option>)}
              </select>
            </label>
            <label className="inline">Pages au maximum
              <select className="input" value={maxPages} disabled={busy} onChange={(e) => setMaxPages(Number(e.target.value))}>
                {[20, 50, 100, 200, 500].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          </div>
        )}

        {note && <small className="muted" role="status">{note}</small>}
        {error && <div className="error-box" role="alert">{error}</div>}

        {items.length > 0 && (
          <>
            <div className="kinds">
              {counts.length > 1 && counts.map(([kind, n]) => (
                <button key={kind} type="button" className="btn" aria-pressed={kinds.has(kind)}
                  onClick={() => {
                    const next = new Set(kinds);
                    if (!next.delete(kind)) next.add(kind);
                    setKinds(next);
                  }}>{KINDS[kind] ?? kind} ({n})</button>
              ))}
              <input className="input" type="search" placeholder="Filtrer" aria-label="Filtrer la liste"
                value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <label className="torrent-all">
              <input type="checkbox" checked={allVisible} disabled={!visible.length} onChange={toggleAll} />
              {chosen.length} choisi(s) · {visible.length} affiché(s)
            </label>
            <div className="pick-list tall">
              {visible.map((i) => (
                <label key={i.url} title={i.url}>
                  <input type="checkbox" checked={selected.has(i.url)} onChange={() => {
                    const next = new Set(selected);
                    if (!next.delete(i.url)) next.add(i.url);
                    setSelected(next);
                  }} />
                  <span>{mode === "playlist" ? i.title : fileName(i.url)}
                    {mode !== "playlist" && i.title && <em> — {i.title}</em>}</span>
                  <small>{duration(i.duration_seconds) || (mode === "playlist" ? "" : hostOf(i.url))}</small>
                </label>
              ))}
              {!visible.length && <p className="muted">Aucun fichier avec ce filtre.</p>}
            </div>

            {hasStreams && (
              <div className="row wrap">
                <label className="inline">Qualité des vidéos
                  <select className="input" value={quality} onChange={(e) => setQuality(e.target.value)}>
                    {QUALITIES.map((q) => <option key={q.id} value={q.id}>{q.label}</option>)}
                  </select>
                </label>
                <ExtrasPicker value={extras} onChange={setExtras}
                  audio={["mp3", "m4a", "opus", "flac"].includes(format.ext)} />
              </div>
            )}
            <div className="field">
              <label htmlFor="collect-dir">Dossier de destination</label>
              <input id="collect-dir" className="input" value={outputDir} onChange={(e) => setOutputDir(e.target.value)} />
            </div>
            <div className="extras">
              {title && (
                <label><input type="checkbox" checked={folder} onChange={(e) => setFolder(e.target.checked)} />
                  Ranger dans « {safe(title).slice(0, 50)} »</label>
              )}
              {mode === "playlist" && (
                <label><input type="checkbox" checked={numbered} onChange={(e) => setNumbered(e.target.checked)} />
                  Numéroter les fichiers</label>
              )}
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={onClose}>Annuler</button>
              <button type="button" className="btn btn-primary" disabled={!chosen.length || adding > 0} onClick={start}>
                <ListPlus size={14} />
                {adding ? `Ajout ${adding} / ${chosen.length}…` : `Télécharger ${chosen.length} fichier(s)`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
