import React, { useState } from "react";
import { ArrowLeft, Lock, ShieldCheck, Trash2, Unlock, Delete } from "lucide-react";
import type { DownloadTask } from "../types";

interface Props {
  privateIds: string[];
  tasks: DownloadTask[];
  onTogglePrivate: (id: string) => void;
  onClose: () => void;
}

const PIN_KEY = "opendm-vault-pin";

export const PrivateVaultModal: React.FC<Props> = ({
  privateIds,
  tasks,
  onTogglePrivate,
  onClose,
}) => {
  const savedPin = localStorage.getItem(PIN_KEY);
  const [pinInput, setPinInput] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const privateTasks = tasks.filter(
    (t) => privateIds.includes(t.id) && t.stage === "completed"
  );

  const handleDigit = (d: string) => {
    setError(null);
    if (pinInput.length >= 4) return;
    const next = pinInput + d;
    setPinInput(next);

    if (next.length === 4) {
      if (!savedPin) {
        localStorage.setItem(PIN_KEY, next);
        setUnlocked(true);
      } else if (next === savedPin) {
        setUnlocked(true);
      } else {
        setError("Code PIN incorrect");
        setTimeout(() => setPinInput(""), 350);
      }
    }
  };

  const handleBackspace = () => {
    setError(null);
    setPinInput((p) => p.slice(0, -1));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        style={{ width: 380, maxWidth: "95vw" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" className="btn btn-icon" onClick={onClose}>
              <ArrowLeft size={16} />
            </button>
            <Lock size={16} color="var(--warning)" />
            VIDÉOS PRIVÉES
          </span>
          {unlocked && (
            <button
              type="button"
              className="btn"
              style={{ fontSize: 11, padding: "4px 8px" }}
              onClick={() => {
                localStorage.removeItem(PIN_KEY);
                setUnlocked(false);
                setPinInput("");
              }}
            >
              Changer PIN
            </button>
          )}
        </div>

        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
          Le code protège cette vue uniquement. Les fichiers restent accessibles sur le disque sans chiffrement.
        </p>
        {!unlocked ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 16,
              padding: "12px 0",
            }}
          >
            <ShieldCheck size={36} color="var(--warning)" />
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {savedPin
                ? "Saisissez votre PIN"
                : "Créez votre PIN à 4 chiffres"}
            </div>

            <div style={{ display: "flex", gap: 12 }}>
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: "50%",
                    background:
                      idx < pinInput.length ? "var(--text)" : "var(--border)",
                  }}
                />
              ))}
            </div>

            {error && (
              <div style={{ color: "var(--danger)", fontSize: 12 }}>{error}</div>
            )}

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, 72px)",
                gap: 10,
              }}
            >
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
                <button
                  key={d}
                  type="button"
                  className="btn"
                  style={{
                    height: 52,
                    justifyContent: "center",
                    fontSize: 18,
                    fontWeight: 600,
                  }}
                  onClick={() => handleDigit(d)}
                >
                  {d}
                </button>
              ))}
              <div />
              <button
                type="button"
                className="btn"
                style={{
                  height: 52,
                  justifyContent: "center",
                  fontSize: 18,
                  fontWeight: 600,
                }}
                onClick={() => handleDigit("0")}
              >
                0
              </button>
              <button
                type="button"
                className="btn"
                style={{ height: 52, justifyContent: "center" }}
                onClick={handleBackspace}
                aria-label="Effacer"
              >
                <Delete size={18} />
              </button>
            </div>
          </div>
        ) : privateTasks.length === 0 ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13, padding: 16 }}>
            Aucune vidéo privée pour le moment. Utilisez le bouton cadenas sur
            un fichier terminé pour le protéger ici.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {privateTasks.map((t) => (
              <div
                key={t.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: 10,
                  background: "var(--bg)",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="filename-main">{t.filename}</div>
                  <div className="filename-sub">{t.output_path}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-icon"
                    title="Retirer du coffre"
                    onClick={() => onTogglePrivate(t.id)}
                  >
                    <Unlock size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    title="Supprimer"
                    onClick={() => onTogglePrivate(t.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
