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
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedUrls = urlsText
    .split(/\r?\n/)
    .map((u) => u.trim())
    .filter((u) => u.startsWith("http://") || u.startsWith("https://"));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (parsedUrls.length === 0) return;
    setError(null);
    setSubmitting(true);
    try {
      for (const url of parsedUrls) {
        await api.startDownload({
          url,
          output_dir: outputDir.trim() || undefined,
          segments,
          download_subtitles: downloadSubtitles,
        });
      }
      onBatchStarted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <span>Téléchargement par lot (Batch URLs)</span>
          <button type="button" className="btn btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="field">
          <label>
            Collez une URL par ligne ({parsedUrls.length} URL valide
            {parsedUrls.length > 1 ? "s" : ""})
          </label>
          <textarea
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
          <button type="button" className="btn" onClick={onClose}>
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
