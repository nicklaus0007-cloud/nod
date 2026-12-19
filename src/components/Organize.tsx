import { useState, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { clock, minutes } from "../format";
import type { CustomCategory, WeeklyWindow } from "../types";

function Dialog({ title, onClose, onSubmit, children }: {
  title: string; onClose: () => void; onSubmit: (e: FormEvent) => void; children: ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>
        <div className="modal-header"><span>{title}</span>
          <button type="button" className="btn btn-icon" aria-label="Fermer" onClick={onClose}><X size={16} /></button></div>
        {children}
      </form>
    </div>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface EditProps<T> { initial?: T; onClose: () => void; onSave: (value: T) => Promise<void>; onDelete?: () => Promise<void> }

function useSaving(onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
      onClose();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  const footer = (onDelete?: () => Promise<void>) => (
    <>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="row dialog-foot">
        {onDelete && <button type="button" className="btn danger" disabled={busy} onClick={() => run(onDelete)}>Supprimer</button>}
        <span />
        <button type="button" className="btn" onClick={onClose}>Annuler</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>Enregistrer</button>
      </div>
    </>
  );
  return { run, footer };
}

export function QueueDialog({ initial, onClose, onSave, onDelete }: EditProps<WeeklyWindow>) {
  const [name, setName] = useState(initial?.name ?? "Nuit");
  const [days, setDays] = useState(initial?.days ?? 127);
  const [from, setFrom] = useState(clock(initial?.start ?? 23 * 60));
  const [until, setUntil] = useState(clock(initial?.end ?? 6 * 60));
  const { run, footer } = useSaving(onClose);
  return (
    <Dialog title={initial ? "Modifier la file" : "Nouvelle file horaire"} onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSave({ name: name.trim(), days, start: minutes(from), end: minutes(until) }));
      }}>
      <div className="weekly">
        <div className="row">
          <label>Nom<input className="input" value={name} required maxLength={40} autoFocus onChange={(e) => setName(e.target.value)} /></label>
          <label>Début<input type="time" className="input" value={from} required onChange={(e) => setFrom(e.target.value)} /></label>
          <label>Fin<input type="time" className="input" value={until} required onChange={(e) => setUntil(e.target.value)} /></label>
        </div>
        <div className="weekdays" role="group" aria-label="Jours">
          {["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"].map((day, i) => (
            <button type="button" className="btn" key={day} aria-pressed={Boolean(days & (1 << i))}
              onClick={() => setDays((d) => d ^ (1 << i))}>{day}</button>))}
        </div>
        <small>{from > until ? "Fin le lendemain. " : ""}Laissez NOD ouvert. Un fichier reprenable s’arrête à l’heure de fin
          et continue au créneau suivant ; une vidéo commencée se termine.</small>
      </div>
      {footer(onDelete)}
    </Dialog>
  );
}

export function CategoryDialog({ initial, onClose, onSave, onDelete }: EditProps<CustomCategory>) {
  const [name, setName] = useState(initial?.name ?? "");
  const [extensions, setExtensions] = useState(initial?.extensions.join(" ") ?? "");
  const { run, footer } = useSaving(onClose);
  return (
    <Dialog title={initial ? "Modifier la catégorie" : "Nouvelle catégorie"} onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        const list = [...new Set(extensions.toLowerCase().split(/[\s,;]+/).map((x) => x.replace(/^\*?\./, "")).filter(Boolean))];
        void run(() => onSave({ name: name.trim(), extensions: list }));
      }}>
      <div className="field"><label htmlFor="cat-name">Nom</label>
        <input id="cat-name" className="input" value={name} required maxLength={40} autoFocus placeholder="Plans 3D" onChange={(e) => setName(e.target.value)} /></div>
      <div className="field"><label htmlFor="cat-ext">Types de fichiers, séparés par des espaces</label>
        <input id="cat-ext" className="input" value={extensions} required placeholder="stl obj step" onChange={(e) => setExtensions(e.target.value)} /></div>
      {footer(onDelete)}
    </Dialog>
  );
}

export function Confirm({ title, children, action, onConfirm, onClose }: {
  title: string; children: ReactNode; action: string; onConfirm: () => void; onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose} onSubmit={(e) => { e.preventDefault(); onClose(); onConfirm(); }}>
      <p className="confirm-text">{children}</p>
      <div className="row dialog-foot"><span />
        <button type="button" className="btn" autoFocus onClick={onClose}>Annuler</button>
        <button type="submit" className="btn danger">{action}</button></div>
    </Dialog>
  );
}

const PRESETS = [0, 512, 1024, 2048, 5120, 10240, 20480];
export function LimitPopover({ x, y, value, onPick, onClose }: {
  x: number; y: number; value: number; onPick: (kbps: number) => void; onClose: () => void;
}) {
  const [custom, setCustom] = useState(value ? String(value / 1024) : "");
  const pick = (n: number) => { onPick(n); onClose(); };
  return (
    <div className="popover-layer" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <form className="menu limit" role="dialog" aria-label="Limite de débit"
        style={{ left: Math.max(6, Math.min(x, window.innerWidth - 250)), top: Math.max(6, Math.min(y, window.innerHeight - 200)) }}
        onSubmit={(e) => { e.preventDefault(); pick(Math.max(0, Math.round(Number(custom.replace(",", ".")) * 1024) || 0)); }}>
        <b>Limite de débit</b>
        <div>{PRESETS.map((n) => (
          <button key={n} type="button" aria-pressed={value === n} onClick={() => pick(n)}>
            {n === 0 ? "Aucune" : n < 1024 ? `${n} Ko/s` : `${n / 1024} Mo/s`}</button>))}</div>
        <label>Autre (Mo/s)<input className="input" inputMode="decimal" autoFocus value={custom} onChange={(e) => setCustom(e.target.value)} /></label>
        <button type="submit" className="btn btn-primary">Appliquer</button>
      </form>
    </div>
  );
}
