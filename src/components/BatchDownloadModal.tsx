import React, { useState } from "react";
import { X, ListPlus } from "lucide-react";
import { api } from "../api";

interface Props {
  defaultDownloadDir: string;
  defaultSegments: number;
  onClose: () => void;
  onBatchStarted: () => void;
}

export const BatchDownloadModal: React.FC<Props> = ({
  defaultDownloadDir,
  defaultSegments,
  onClose,
  onBatchStarted,
}) => {
  const [urlsText, setUrlsText] = useState("");
  const [outputDir, setOutputDir] = useState(defaultDownloadDir);
  const [segments, setSegments] = useState(defaultSegments);
  const [downloadSubtitles, setDownloadSubtitles] = useState(false);
  const [priority, setPriority] = useState(false);
  const [timing, setTiming] = useState("now");
  const [scheduled, setScheduled] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedUrls = Array.from(new Set(urlsText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith("http://") || u.startsWith("https://"))));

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
      for (const url of parsedUrls) {
        await api.startDownload({
          url,
          output_dir: outputDir.trim() || undefined,
          segments,
          priority,
          scheduled_at: start?.toISOString(),
          download_subtitles: downloadSubtitles,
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
        className="modal"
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
              <option value="now">Maintenant</option>
              <option value="night">Cette nuit à minuit</option>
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
