import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Copy, ExternalLink } from "lucide-react";
import { bytes, categoryName, categoryOf, percent, percentText, queueText, rate, span, statusOf } from "../format";
import type { DownloadTask, OpenDmConfig } from "../types";
import { Bar } from "./DownloadList";
import { Spark } from "./Sidebar";

type Tab = "connections" | "speed" | "info";
const TABS: { id: Tab; label: string }[] = [
  { id: "connections", label: "Connexions" }, { id: "speed", label: "Débit" }, { id: "info", label: "Infos" },
];
const RECEIVING = "Réception des données...";

/** Débit de chaque morceau, mesuré entre deux relevés. */
function useSegmentSpeeds(task: DownloadTask): (number | null)[] {
  const last = useRef<{ id: string; at: number; got: number[]; speeds: (number | null)[] }>({ id: "", at: 0, got: [], speeds: [] });
  const at = Date.parse(task.updated_at);
  const prev = last.current;
  if (prev.id !== task.id || at !== prev.at) {
    const got = task.segment_progress.map((s) => s.downloaded);
    const seconds = (at - prev.at) / 1000;
    const comparable = prev.id === task.id && prev.got.length === got.length && seconds > 0.1 && seconds < 10;
    last.current = {
      id: task.id, at, got,
      speeds: got.map((n, i) => (comparable ? Math.max(0, (n - prev.got[i]) / seconds) * 0.6 + (prev.speeds[i] ?? (n - prev.got[i]) / seconds) * 0.4 : null)),
    };
  }
  return last.current.speeds;
}

function Connections({ task, speeds }: { task: DownloadTask; speeds: (number | null)[] }) {
  const parts = task.segment_progress;
  const working = statusOf(task.stage) === "active";
  if (task.stage === "completed") {
    return <p className="panel-note">Fichier complet. {parts.length > 1 ? `Reçu en ${parts.length} morceaux.` : ""}</p>;
  }
  if (!parts.length) {
    const value = percent(task);
    return (
      <div className="panel-single">
        <p className="panel-note">
          {task.content_type === "streaming_video" ? "Vidéo : yt-dlp gère lui-même les connexions au site."
            : task.content_type === "torrent" ? "Torrent : les morceaux viennent de plusieurs utilisateurs."
            : "Les connexions s’affichent au démarrage du téléchargement."}
        </p>
        <div><Bar task={task} /><b>{value == null ? bytes(task.downloaded_bytes) : percentText(value)}</b></div>
      </div>
    );
  }
  const total = task.total_bytes || 1;
  // Les morceaux en cours d'abord ; les autres ensuite, dans l'ordre du fichier.
  const order = parts.map((s, i) => ({ s, i, size: s.end - s.start + 1 }))
    .sort((a, b) => Number(b.s.status === RECEIVING && working) - Number(a.s.status === RECEIVING && working) || a.i - b.i);
  return (
    <>
      <div className="file-map">
        <span>Carte du fichier</span>
        <div>{parts.map((s, i) => {
          const size = s.end - s.start + 1;
          return <i key={s.index} style={{ flexGrow: size / total }} title={`${bytes(s.start)} – ${bytes(s.end + 1)}`}>
            <u className={`tone-${i % 8}`} style={{ width: `${Math.min(100, (s.downloaded / size) * 100)}%` }} /></i>;
        })}</div>
        <span>{parts.length} morceaux</span>
      </div>
      <div className="segments">
        {order.map(({ s, i, size }) => (
          <div key={s.index}>
            <small>{String(s.index).padStart(2, "0")}</small>
            <i><u className={`tone-${i % 8}`} style={{ width: `${Math.min(100, (s.downloaded / size) * 100)}%` }} /></i>
            <small>{bytes(s.start)} – {bytes(s.end + 1)}</small>
            <small>{s.downloaded >= size ? "reçu" : !working ? "en pause" : s.status === RECEIVING ? (speeds[i] == null ? "…" : rate(speeds[i]!)) : "attente"}</small>
          </div>
        ))}
      </div>
    </>
  );
}

export function DetailsPanel({ task, config, samples, open, onOpen, onDetach, onCopy }: {
  task: DownloadTask; config: OpenDmConfig | null; samples: number[]; open: boolean;
  onOpen: (open: boolean) => void; onDetach: () => void; onCopy: (text: string, what: string) => void;
}) {
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem("nod-panel-tab") as Tab) || "connections");
  const speeds = useSegmentSpeeds(task);
  const [height, setHeight] = useState(() => Number(localStorage.getItem("nod-panel-height")) || 180);
  useEffect(() => { localStorage.setItem("nod-panel-tab", tab); }, [tab]);
  useEffect(() => { localStorage.setItem("nod-panel-height", String(height)); }, [height]);

  const receiving = statusOf(task.stage) === "active" ? task.segment_progress.filter((s) => s.status === RECEIVING).length : 0;
  const seconds = (task.active_ms ?? 0) / 1000;
  const average = seconds >= 1 ? task.downloaded_bytes / seconds : null;
  const info: [string, string | null | undefined, boolean?][] = [
    ["Fichier", task.output_path, true],
    ["Adresse", task.url, true],
    ["Page d’origine", task.page_url || task.referrer, true],
    ["Taille", bytes(task.total_bytes)],
    ["Catégorie", categoryName(categoryOf(task, config))],
    ["Qualité", task.quality],
    ["File", task.window ? `${task.window.name} (${queueText(task.window)})` : "Principale"],
    ["Liste", task.group],
    ["Reprise possible", task.supports_ranges || task.content_type !== "standard_file" ? "Oui" : "Non"],
    ["Ajouté", new Date(task.created_at).toLocaleString("fr-FR")],
    ["Temps de transfert", seconds >= 1 ? span(seconds) : null],
    ["SHA-256", task.sha256, true],
    ["Erreur", task.error],
  ];

  return (
    <section className={open ? "panel" : "panel closed"} aria-label="Détails du fichier">
      {open && <div className="panel-grip" role="separator" aria-orientation="horizontal" title="Glisser pour agrandir"
        onPointerDown={(e) => {
          const [from, base, grip] = [e.clientY, height, e.currentTarget];
          grip.setPointerCapture(e.pointerId);
          grip.onpointermove = (m) => setHeight(Math.max(110, Math.min(window.innerHeight * 0.6, base + from - m.clientY)));
          grip.onpointerup = () => { grip.onpointermove = null; };
        }} />}
      <header>
        <div role="tablist">
          {TABS.map((t) => <button key={t.id} type="button" role="tab" aria-selected={open && tab === t.id}
            onClick={() => { setTab(t.id); onOpen(true); }}>{t.label}</button>)}
        </div>
        <span title={task.filename}>{task.filename}</span>
        {receiving > 0 && <em>{receiving} connexion{receiving > 1 ? "s" : ""}</em>}
        <button type="button" title="Ouvrir la fenêtre de suivi" onClick={onDetach}><ExternalLink size={15} /></button>
        <button type="button" title={open ? "Replier les détails" : "Déplier les détails"} aria-expanded={open}
          onClick={() => onOpen(!open)}>{open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</button>
      </header>
      {open && (
        <div className="panel-body" style={{ height }}>
          {tab === "connections" && <Connections task={task} speeds={speeds} />}
          {tab === "speed" && (
            <>
              <dl className="figures">
                <div><dt>Actuel</dt><dd>{rate(task.speed_bps)}</dd></div>
                <div><dt>Moyenne</dt><dd>{average == null ? "—" : rate(average)}</dd></div>
                <div><dt>Pic affiché</dt><dd>{rate(Math.max(0, ...samples))}</dd></div>
                <div><dt>Temps restant</dt><dd>{statusOf(task.stage) === "active" ? span(task.eta_seconds) : "—"}</dd></div>
              </dl>
              {samples.length > 1 ? <Spark samples={samples} height={Math.max(50, height - 90)} />
                : <p className="panel-note">La courbe apparaît pendant le téléchargement.</p>}
            </>
          )}
          {tab === "info" && (
            <dl className="facts">
              {info.filter(([, v]) => v).map(([label, value, copy]) => (
                <div key={label}><dt>{label}</dt><dd title={value!}>{value}</dd>
                  {copy && <button type="button" title={`Copier : ${label}`} onClick={() => onCopy(value!, label)}><Copy size={13} /></button>}</div>
              ))}
            </dl>
          )}
        </div>
      )}
    </section>
  );
}
