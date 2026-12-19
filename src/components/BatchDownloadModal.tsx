import React, { useState } from "react";
import { X, ListPlus } from "lucide-react";
import { api } from "../api";
import { queueText } from "../format";
import type { WeeklyWindow } from "../types";

interface Props {
  defaultDownloadDir: string;
  defaultSegments: number;
  onClose: () => void;
  onBatchStarted: () => void;
  initialText?: string;
  /** Files horaires enregistrées. */
  queues?: WeeklyWindow[];
}

export const BatchDownloadModal: React.FC<Props> = ({
  defaultDownloadDir,
  defaultSegments,
  onClose,
  onBatchStarted,
  initialText = "",
  queues = [],
}) => {
  const [urlsText, setUrlsText] = useState(initialText);
  const [outputDir, setOutputDir] = useState(defaultDownloadDir);
  const [segments, setSegments] = useState(defaultSegments);
  const [downloadSubtitles, setDownloadSubtitles] = useState(false);
  const [priority, setPriority] = useState(false);
  const [timing, setTiming] = useState("now");
  const [name, setName] = useState("Nuit");
  const [days, setDays] = useState(127);
  const [from, setFrom] = useState("23:00");
  const [until, setUntil] = useState("06:00");
  const minutes = (time: string) => Number(time.slice(0,2))*60 + Number(time.slice(3,5));
  const [scheduled, setScheduled] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedUrls = Array.from(new Set(urlsText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith("http://") || u.startsWith("https://") || u.startsWith("magnet:?"))));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (parsedUrls.length === 0) return;
    setError(null);
    setSubmitting(true);
    let added = 0;
    try {
      let start: Date | undefined;
      if (timing === "night") {
        start = new Date();
        start.setDate(start.getDate() + 1);
        start.setHours(0, 0, 0, 0);
      } else if (timing === "custom") {
        start = new Date(scheduled);
        if (!(start.getTime() > Date.now())) throw new Error("Choisissez une date de départ future.");
      }
      const window = timing === "weekly"
        ? { name:name.trim(), days, start:minutes(from), end:minutes(until) }
        : queues.find((q) => "queue:" + q.name === timing);
      if (timing === "weekly" && (!window?.name || days === 0 || from === until)) {
        throw new Error("Indiquez un nom, au moins un jour et deux heures différentes.");
      }
      for (const url of parsedUrls) {
        await api.startDownload({
          url,
          output_dir: outputDir.trim() || undefined,
          segments,
          priority,
          window,
          scheduled_at: start?.toISOString(),
          download_subtitles: downloadSubtitles,
          // Départ immédiat : chaque lien est analysé à son tour, l'ajout est instantané.
          deferred: timing === "now",
        });
        added++;
      }
      onBatchStarted();
      onClose();
    } catch (err) {
      if (added) {
        setUrlsText(parsedUrls.slice(added).join("\n"));
        onBatchStarted();
      }
      setError((added ? added + " ajoutés. Il reste les liens ci-dessous. " : "") +
        (err instanceof Error ? err.message : String(err)));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={submitting ? undefined : onClose}>
      <form
        className="modal batch-modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <span>Ajouter une liste de liens</span>
          <button type="button" className="btn btn-icon" disabled={submitting} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="field">
          <label>
            Collez une URL par ligne ({parsedUrls.length} URL valide
            {parsedUrls.length > 1 ? "s" : ""})
          </label>
          <textarea disabled={submitting}
            className="input"
            rows={6}
            placeholder={"https://example.com/file1.zip\nhttps://www.youtube.com/watch?v=..."}
            value={urlsText}
            onChange={(e) => setUrlsText(e.target.value)}
            autoFocus
          />
        </div>

        <div className="row">
          <div className="field" style={{ flex: 2 }}>
            <label>Dossier de destination</label>
            <input
              className="input"
              value={outputDir}
              onChange={(e) => setOutputDir(e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>Connexions HTTP maximum par fichier</label>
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

        <div className="row">
          <div className="field" style={{flex:1}}>
            <label htmlFor="batch-start">Départ du lot</label>
            <select id="batch-start" className="input" disabled={submitting} value={timing} onChange={e => setTiming(e.target.value)}>
              {queues.map((q) => <option key={q.name} value={"queue:" + q.name}>File « {q.name} » ({queueText(q)})</option>)}
              <option value="now">Maintenant</option>
              <option value="night">Cette nuit à minuit</option>
              <option value="weekly">Créneau hebdomadaire</option>
              <option value="custom">Date et heure…</option>
            </select>
          </div>
          <label className="priority-line">
            <input type="checkbox" disabled={submitting} checked={priority} onChange={e => setPriority(e.target.checked)} />
            Prioritaire dans la file
          </label>
        </div>
        {timing === "custom" && <input aria-label="Heure de départ" className="input" type="datetime-local"
          required disabled={submitting} value={scheduled} onChange={e => setScheduled(e.target.value)} />}
        {timing === "weekly" && <fieldset className="weekly" disabled={submitting}>
          <legend>File récurrente</legend>
          <div className="row">
            <label>Nom de la file<input className="input" value={name} onChange={e=>setName(e.target.value)} required maxLength={40}/></label>
            <label>Début<input type="time" className="input" value={from} required onChange={e=>setFrom(e.target.value)}/></label>
            <label>Fin<input type="time" className="input" value={until} required onChange={e=>setUntil(e.target.value)}/></label>
          </div>
          <div className="weekdays" aria-label="Jours de départ">
            {["Lun","Mar","Mer","Jeu","Ven","Sam","Dim"].map((day,i)=>
              <button type="button" className="btn" key={day} aria-pressed={Boolean(days & (1<<i))}
                onClick={()=>setDays(d=>d^(1<<i))}>{day}</button>)}
          </div>
          <small>{from > until ? "Fin le lendemain. " : ""}Heure locale. Les fichiers reprenables par segments
            attendent le prochain créneau à la fermeture. Les vidéos et les autres transferts lancés finissent.
            Chaque fichier est téléchargé une seule fois.</small>
        </fieldset>}
        {timing !== "now" && <small>Laissez NOD ouvert pour démarrer à l’heure prévue.</small>}
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 12,
            color: "var(--text-muted)",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={downloadSubtitles}
            onChange={(e) => setDownloadSubtitles(e.target.checked)}
          />
          Télécharger et intégrer les sous-titres (.srt / .vtt) pour les vidéos
        </label>

        {error && <div className="error-box">{error}</div>}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>
            Annuler
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || parsedUrls.length === 0}
          >
            <ListPlus size={14} />
            {submitting
              ? "Ajout en file..."
              : `Ajouter ${parsedUrls.length} téléchargement(s)`}
          </button>
        </div>
      </form>
    </div>
  );
};
