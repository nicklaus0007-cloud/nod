import { useEffect, useState } from "react";
import { ArrowDownToLine, Pause, Play } from "lucide-react";
import { api } from "../api";
import type { DownloadTask } from "../types";

const stages: Record<string, string> = {
  queued: "En attente", paused: "En pause", initializing: "Préparation",
  detecting_content: "Analyse", downloading_file: "Réception", processing_stream: "Vidéo",
  assembling_and_muxing: "Assemblage", post_processing: "Vérification",
};
function speed(bytes: number) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " Mio/s" : Math.round(bytes / 1024) + " Kio/s";
}
function publicOnly(list: DownloadTask[]) {
  try {
    const ids = JSON.parse(localStorage.getItem("opendm-private-ids") ?? "[]");
    if (!Array.isArray(ids)) return [];
    const hidden = new Set(ids);
    return list.filter(t => stages[t.stage] && !hidden.has(t.id));
  } catch { return []; }
}
export function Monitor() {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let closed = false, timer = 0;
    function sync() {
      document.documentElement.dataset.theme = localStorage.getItem("opendm-theme") || "flux";
      document.documentElement.dataset.mode = localStorage.getItem("opendm-mode") || "dark";
      setTasks(publicOnly);
    }
    async function tick() {
      try {
        const list = await api.listDownloads();
        if (!closed) { setTasks(publicOnly(list)); setOffline(false); }
      } catch {
        if (!closed) { setOffline(true); setTasks([]); }
      } finally {
        if (!closed) timer = window.setTimeout(tick, 750);
      }
    }
    sync();
    window.addEventListener("storage", sync);
    void tick();
    return () => { closed = true; clearTimeout(timer); window.removeEventListener("storage", sync); };
  }, []);
  async function change(t: DownloadTask) {
    setBusy(true); setError("");
    try {
      if (t.stage === "paused") await api.resumeDownload(t.id);
      else await api.pauseDownload(t.id);
      setTasks(publicOnly(await api.listDownloads()));
    } catch { setError("Action impossible. Vérifiez la file principale."); }
    finally { setBusy(false); }
  }
  const total = tasks.reduce((sum,t) => sum + (t.stage === "paused" ? 0 : t.speed_bps), 0);
  return <main className="transfer-monitor">
    <header><ArrowDownToLine size={17}/> Transferts ({tasks.length}) <strong>{speed(total)}</strong></header>
    {error && <p role="alert">{error}</p>}
    {!tasks.length && <p>{offline ? "Connexion au moteur interrompue" : "Aucun transfert à suivre"}</p>}
    {tasks.map(t => {
      const percent = t.total_bytes ? Math.min(100, 100*t.downloaded_bytes/t.total_bytes) : undefined;
      const paused = t.stage === "paused";
      return <article key={t.id}>
        <div><b title={t.filename}>{t.filename}</b>
          <progress aria-label={t.filename} value={percent} max={100}/>
          <small>{stages[t.stage]} {percent !== undefined && " · " + Math.floor(percent) + " %"}
            {!paused && t.speed_bps > 0 && " · " + speed(t.speed_bps)}</small>
        </div>
        {["queued","paused","downloading_file","processing_stream"].includes(t.stage) &&
          <button className="btn btn-icon" title={paused ? "Reprendre" : "Mettre en pause"}
            disabled={busy} onClick={() => change(t)}>{paused ? <Play size={15}/> : <Pause size={15}/>}</button>}
      </article>;
    })}
  </main>;
}
