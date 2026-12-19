import { useEffect, useState } from "react";
import { ArrowDown, Maximize2, Pause, Play, X } from "lucide-react";
import { api } from "../api";
import { STAGES, canPause, percent, percentText, rate, span, statusOf } from "../format";
import type { DownloadTask, OpenDmConfig } from "../types";
import { applyTheme, privateIds } from "./CompleteWindow";
import { Bar } from "./DownloadList";
import { Thumb } from "./Thumb";

function publicOnly(list: DownloadTask[]) {
  const hidden = privateIds();
  const open = list.filter((t) => hidden && !hidden.has(t.id) && ["active", "waiting"].includes(statusOf(t.stage)));
  return [...open.filter((t) => statusOf(t.stage) === "active"), ...open.filter((t) => statusOf(t.stage) !== "active")];
}

/** Mini-fenêtre toujours visible : débit total et fichiers en cours. */
export function Monitor() {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [config, setConfig] = useState<OpenDmConfig | null>(null);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let closed = false, timer = 0;
    const sync = () => { applyTheme(); setTasks(publicOnly); };
    const tick = async () => {
      try {
        const list = await api.listDownloads();
        if (!closed) { setTasks(publicOnly(list)); setOffline(false); }
      } catch {
        if (!closed) { setOffline(true); setTasks([]); }
      } finally {
        if (!closed) timer = window.setTimeout(tick, 750);
      }
    };
    sync();
    api.getConfig().then(setConfig).catch(() => {});
    window.addEventListener("storage", sync);
    void tick();
    return () => { closed = true; clearTimeout(timer); window.removeEventListener("storage", sync); };
  }, []);

  const active = tasks.filter((t) => statusOf(t.stage) === "active");
  const total = active.reduce((sum, t) => sum + t.speed_bps, 0);
  return (
    <main className="mini">
      <header onPointerDown={(e) => { if (e.button === 0 && !(e.target as Element).closest("button")) void api.dragSelf(); }}>
        <ArrowDown size={15} /><strong>{rate(total)}</strong><span>{active.length} en cours</span>
        <button type="button" title="Ouvrir NOD" aria-label="Ouvrir NOD" onClick={() => void api.showMain()}><Maximize2 size={14} /></button>
        <button type="button" title="Fermer" aria-label="Fermer" onClick={() => void api.closeSelf()}><X size={16} /></button>
      </header>
      {error && <p role="alert">{error}</p>}
      {!tasks.length && <p>{offline ? "Connexion au moteur interrompue" : "Aucun transfert en cours"}</p>}
      {tasks.map((t) => {
        const value = percent(t);
        const paused = t.stage === "paused";
        return (
          <article key={t.id}>
            <div><Thumb task={t} config={config} /><b title={t.filename}>{t.filename}</b>
              {(canPause(t) || paused) && <button type="button" title={paused ? "Reprendre" : "Mettre en pause"}
                onClick={() => {
                  setError("");
                  const work: Promise<unknown> = paused ? api.resumeDownload(t.id) : api.pauseDownload(t.id);
                  work.catch((e) => setError(String(e)));
                }}>{paused ? <Play size={14} /> : <Pause size={14} />}</button>}
              <strong>{value == null ? "" : percentText(value)}</strong></div>
            <Bar task={t} />
            <small>{statusOf(t.stage) === "active" && t.speed_bps
              ? `${rate(t.speed_bps)}${t.eta_seconds != null ? ` · reste ${span(t.eta_seconds)}` : ""}` : STAGES[t.stage]}</small>
          </article>
        );
      })}
    </main>
  );
}
