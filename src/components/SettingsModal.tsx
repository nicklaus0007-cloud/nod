import React, { useEffect, useState } from "react";
import { X, Save } from "lucide-react";
import { api } from "../api";
import type { OpenDmConfig, ToolStatus } from "../types";

interface Props {
  onClose: () => void;
  onSaved: (tools: ToolStatus, cfg: OpenDmConfig) => void;
}

export const SettingsModal: React.FC<Props> = ({ onClose, onSaved }) => {
  const [cfg, setCfg] = useState<OpenDmConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getConfig().then(setCfg).catch((e) => setError(String(e)));
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cfg) return;
    setSaving(true);
    setError(null);
    try {
      const tools = await api.updateConfig(cfg);
      onSaved(tools, cfg);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal batch-modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <span>Paramètres de NOD</span>
          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            aria-label="Fermer"
          >
            <X size={16} />
          </button>
        </div>

        {cfg ? (
          <>
            <div className="field">
              <label>Dossier de téléchargement</label>
              <input
                className="input"
                value={cfg.download_dir}
                onChange={(e) =>
                  setCfg({ ...cfg, download_dir: e.target.value })
                }
              />
            </div>

            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label>Connexions HTTP max par fichier</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={32}
                  value={cfg.default_segments}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      default_segments: Number(e.target.value) || 8,
                    })
                  }
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>Port navigateur (après redémarrage)</label>
                <input
                  className="input"
                  type="number"
                  value={cfg.bridge_port}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      bridge_port: Number(e.target.value) || 45678,
                    })
                  }
                />
                {cfg.bridge_port !== 45678 && (
                  <button type="button" className="btn" onClick={() => setCfg({...cfg, bridge_port: 45678})}>
                    Rétablir le port des extensions (45678)
                  </button>
                )}
              </div>
            </div>

            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label>Téléchargements simultanés max</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={16}
                  value={cfg.max_concurrent_downloads}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      max_concurrent_downloads: Number(e.target.value) || 4,
                    })
                  }
                />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>Débit partagé HTTP et vidéo (Kio/s)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  placeholder="Illimité"
                  value={cfg.bandwidth_limit_kbps ?? ""}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      bandwidth_limit_kbps: e.target.value
                        ? Number(e.target.value)
                        : null,
                    })
                  }
                />
              </div>
            </div>

            <small>Vide ou 0 pour un débit illimité. Chaque vidéo yt-dlp réserve une part selon le nombre de transferts simultanés.
              HTTP partage le reste. Mettez les vidéos en pause avant de modifier cette limite. Les outils externes peuvent dépasser ponctuellement la cible.</small>
            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label>Disposition capture vidéo (Chrome / Firefox / Brave)</label>
                <select
                  className="select"
                  value={cfg.overlay_position ?? "top-right"}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      overlay_position: e.target.value as
                        | "top-right"
                        | "top-left"
                        | "bottom-right"
                        | "bottom-left",
                    })
                  }
                >
                  <option value="top-right">Coin haut droit du média (défaut)</option>
                  <option value="top-left">Coin haut gauche du média</option>
                  <option value="bottom-right">Coin bas droit du média</option>
                  <option value="bottom-left">Coin bas gauche du média</option>
                </select>
              </div>
              <div className="field" style={{ flex: 1, justifyContent: "flex-end" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={cfg.overlay_remember_position ?? true}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        overlay_remember_position: e.target.checked,
                      })
                    }
                  />
                  Mémoriser la position déplacée sur l'écran
                </label>
              </div>
            </div>

            <div className="field">
              <label>Types de fichiers interceptés automatiquement (séparés par des espaces)</label>
              <textarea
                className="input"
                rows={3}
                style={{ resize: "vertical", fontFamily: "monospace", fontSize: 11 }}
                value={(cfg.intercept_extensions ?? []).join(" ").toUpperCase()}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    intercept_extensions: e.target.value
                      .split(/\s+/)
                      .map((s) => s.trim().toLowerCase())
                      .filter(Boolean),
                  })
                }
              />
            </div>

            <div className="field">
              <label>Chemin yt-dlp (optionnel, sinon détecté dans PATH)</label>
              <input
                className="input"
                placeholder="yt-dlp"
                value={cfg.yt_dlp_path ?? ""}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    yt_dlp_path: e.target.value || null,
                  })
                }
              />
            </div>

            <div className="field">
              <label>Chemin FFmpeg (optionnel, sinon détecté dans PATH)</label>
              <input
                className="input"
                placeholder="ffmpeg"
                value={cfg.ffmpeg_path ?? ""}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    ffmpeg_path: e.target.value || null,
                  })
                }
              />
            </div>
          </>
        ) : (
          <div style={{ color: "#94a3b8", fontSize: 13 }}>Chargement...</div>
        )}

        {error && <div className="error-box">{error}</div>}

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>
            Fermer
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || !cfg}
          >
            <Save size={14} />
            {saving ? "Enregistrement..." : "Enregistrer"}
          </button>
        </div>
      </form>
    </div>
  );
};
