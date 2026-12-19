import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, FolderOpen, SquareArrowOutUpRight, X } from "lucide-react";
import { api } from "../api";
import { bytes, rate, span } from "../format";
import type { DownloadTask } from "../types";
import { Thumb } from "./Thumb";

export function applyTheme() {
  document.documentElement.dataset.theme = localStorage.getItem("opendm-theme") || "flux";
  document.documentElement.dataset.mode = localStorage.getItem("opendm-mode") || "dark";
}

/** Téléchargements du coffre privé. `null` si la liste est illisible : rien ne doit alors s'afficher. */
export function privateIds(): Set<string> | null {
  try {
    const ids = JSON.parse(localStorage.getItem("opendm-private-ids") ?? "[]");
    return Array.isArray(ids) ? new Set(ids) : null;
  } catch {
    return null;
  }
}

/** Contenu commun à la fenêtre de fin et à la fenêtre « Info sur le fichier ». */
export function CompleteCard({ task, more, bare, onClose }: {
  task: DownloadTask; more?: React.ReactNode; bare?: boolean; onClose: () => void;
}) {
  const [note, setNote] = useState("");
  const [quiet, setQuiet] = useState(false);
  const seconds = (task.active_ms ?? 0) / 1000;
  const size = task.total_bytes ?? task.downloaded_bytes;
  const act = (work: Promise<void>, close?: boolean) =>
    work.then(() => { if (close) onClose(); }).catch((e) => setNote(String(e)));
  return (
    <div className="complete">
      <header onPointerDown={(e) => { if (bare && e.button === 0 && !(e.target as Element).closest("button")) void api.dragSelf(); }}>
        <span>Téléchargement terminé</span>{more}
        {bare && <button type="button" aria-label="Fermer" title="Fermer" onClick={onClose}><X size={16} /></button>}
      </header>
      <section>
        <span className="ring"><Check size={26} /></span>
        <div><h1 title={task.filename}>{task.filename}</h1>
          <p>{[bytes(size), seconds >= 1 && `terminé en ${span(seconds)}`, seconds >= 1 && `moyenne ${rate(size / seconds)}`].filter(Boolean).join(" · ")}</p></div>
      </section>
      <div className="complete-path" title={task.output_path}><Thumb task={task} config={null} /><code>{task.output_path}</code></div>
      {note && <p className="complete-note" role="status">{note}</p>}
      <footer>
        <label><input type="checkbox" checked={quiet} onChange={(e) => {
          const off = e.target.checked;
          setQuiet(off);
          act(api.patchConfig({ show_complete: !off }).then(() => setNote(off ? "Vous pourrez la rétablir dans Paramètres." : "")));
        }} />Ne plus afficher</label>
        <button type="button" className="btn btn-icon" title="Copier le chemin" aria-label="Copier le chemin"
          onClick={() => act(navigator.clipboard.writeText(task.output_path).then(() => setNote("Chemin copié.")))}><Copy size={15} /></button>
        <button type="button" className="btn" onClick={() => act(api.revealPath(task.output_path), true)}><FolderOpen size={15} /> Ouvrir le dossier</button>
        <button type="button" className="btn btn-primary" onClick={() => act(api.openPath(task.output_path), true)}><SquareArrowOutUpRight size={14} /> Ouvrir</button>
      </footer>
    </div>
  );
}

export function CompleteWindow() {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [at, setAt] = useState(0);
  const count = useRef(0);
  const shown = useRef(false);
  useEffect(() => {
    applyTheme();
    let closed = false;
    let timer = 0;
    const read = async () => {
      const hidden = privateIds();
      const list = (await api.finishedTasks().catch(() => [])).filter((t) => hidden && !hidden.has(t.id));
      if (closed) return;
      if (!list.length) return void api.closeSelf();
      if (list.length !== count.current) setAt(list.length - 1); // le dernier arrivé passe devant
      count.current = list.length;
      setTasks(list);
      timer = window.setTimeout(read, 700);
    };
    void read();
    return () => { closed = true; clearTimeout(timer); };
  }, []);
  const task = tasks[Math.min(at, tasks.length - 1)];
  useEffect(() => {
    if (!task || shown.current) return;
    shown.current = true;
    void api.showSelf();
  }, [task]);
  if (!task) return null;
  return <CompleteCard key={task.id} task={task} bare onClose={() => void api.closeSelf()} more={tasks.length > 1 && (
    <span className="pager">
      <button type="button" aria-label="Fichier précédent" disabled={at === 0} onClick={() => setAt(at - 1)}><ChevronLeft size={15} /></button>
      {at + 1} / {tasks.length}
      <button type="button" aria-label="Fichier suivant" disabled={at >= tasks.length - 1} onClick={() => setAt(at + 1)}><ChevronRight size={15} /></button>
    </span>)} />;
}
