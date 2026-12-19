import React, { useEffect, useState } from "react";
import { X, Save } from "lucide-react";
import { api, isDesktopApp } from "../api";
import type { AppRelease, OpenDmConfig, ToolStatus } from "../types";

interface Props {
  onClose: () => void;
  onSaved: (tools: ToolStatus, cfg: OpenDmConfig) => void;
  release: AppRelease | null;
  onRelease: (release: AppRelease | null) => void;
}

export const SettingsModal: React.FC<Props> = ({ onClose, onSaved, release, onRelease }) => {
  const [cfg, setCfg] = useState<OpenDmConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getConfig().then(setCfg).catch((e) => setError(String(e)));
    if (isDesktopApp()) {
      api.getAutostart().then((on) => { setAutostart(on); setWasAutostart(on); }).catch(() => {});
    }
  }, []);

  const [autostart, setAutostart] = useState(false);
  const [wasAutostart, setWasAutostart] = useState(false);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<string[]>([]);

  const checkUpdates = async () => {
    setChecking(true);
    setReport(["Recherche en cours…"]);
    const lines: string[] = [];
    try {
      lines.push(...(await api.updateTools()).messages);
    } catch (e) {
      lines.push(String(e));
    }
    try {
      const found = await api.checkAppUpdate();
      onRelease(found);
      lines.push(found ? `NOD : version ${found.version} disponible.` : "NOD : à jour.");
    } catch (e) {
      lines.push(`NOD : ${String(e)}`);
    }
    setReport(lines);
    setChecking(false);
  };

  const installUpdate = async () => {
    if (!release) return;
    setChecking(true);
    setReport([`Installation de NOD ${release.version}. NOD va redémarrer.`]);
    try {
      await api.installAppUpdate(release);
    } catch (e) {
      setReport([String(e)]);
      setChecking(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cfg) return;
    setSaving(true);
    setError(null);
    try {
      const tools = await api.updateConfig(cfg);
      if (isDesktopApp() && autostart !== wasAutostart) await api.setAutostart(autostart);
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

            {isDesktopApp() && (
              <fieldset className="weekly">
                <legend>Windows</legend>
                <label className="check"><input type="checkbox" checked={autostart}
                  onChange={(e) => setAutostart(e.target.checked)} />
                  Lancer NOD avec Windows, dans la zone de notification</label>
                <label className="check"><input type="checkbox" checked={cfg.notify}
                  onChange={(e) => setCfg({ ...cfg, notify: e.target.checked })} />
                  Afficher une notification à la fin d’un téléchargement</label>
                <label className="check"><input type="checkbox" checked={cfg.show_complete}
                  onChange={(e) => setCfg({ ...cfg, show_complete: e.target.checked })} />
                  Ouvrir la fenêtre « Téléchargement terminé » à la fin d’un fichier</label>
                <label className="check"><input type="checkbox" checked={cfg.auto_update_tools}
                  onChange={(e) => setCfg({ ...cfg, auto_update_tools: e.target.checked })} />
                  Mettre à jour yt-dlp et FFmpeg automatiquement, et signaler les nouvelles versions de NOD</label>
                <div className="row">
                  <button type="button" className="btn" disabled={checking} onClick={checkUpdates}>
                    Chercher les mises à jour</button>
                  {release && <button type="button" className="btn btn-primary" disabled={checking} onClick={installUpdate}>
                    Installer NOD {release.version}</button>}
                </div>
                {report.map((line) => <small key={line} role="status">{line}</small>)}
              </fieldset>
            )}

            <div className="row">
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="subs">Langues des sous-titres</label>
                <input id="subs" className="input" value={cfg.subtitle_langs} placeholder="fr.*,en.*"
                  title="Codes séparés par des virgules. « all » pour toutes les langues."
                  onChange={(e) => setCfg({ ...cfg, subtitle_langs: e.target.value })} />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="upload">Envoi des torrents (Kio/s, 0 = illimité)</label>
                <input id="upload" className="input" type="number" min={0} value={cfg.torrent_upload_kbps}
                  onChange={(e) => setCfg({ ...cfg, torrent_upload_kbps: Math.max(0, Number(e.target.value) || 0) })} />
              </div>
            </div>

            <div className="field">
              <label htmlFor="min-size">Laisser au navigateur les fichiers de moins de (Mo, 0 = aucun)</label>
              <input id="min-size" className="input" type="number" min={0} step="0.1"
                value={cfg.intercept_min_kb / 1024}
                onChange={(e) => setCfg({ ...cfg, intercept_min_kb: Math.max(0, Math.round((Number(e.target.value) || 0) * 1024)) })} />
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
