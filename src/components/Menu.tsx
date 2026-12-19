import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  hint?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Le menu reste ouvert après ce choix (cases à cocher). */
  stay?: boolean;
  items?: MenuEntry[];
  run?: () => void;
}
export type MenuEntry = MenuItem | "separator" | false | null | undefined;

/** Menu placé au point demandé, toujours entier dans la fenêtre. */
export function Menu({ x, y, entries, label, onClose }: {
  x: number; y: number; entries: MenuEntry[]; label: string; onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [path, setPath] = useState<string | null>(null);
  const [place, setPlace] = useState({ left: x, top: y });
  const parent = entries.find((e): e is MenuItem => !!e && typeof e === "object" && e.label === path);
  const shown = parent?.items ?? entries;

  useLayoutEffect(() => {
    const r = box.current!.getBoundingClientRect();
    setPlace({
      left: Math.max(6, Math.min(x, window.innerWidth - r.width - 6)),
      top: Math.max(6, Math.min(y, window.innerHeight - r.height - 6)),
    });
    box.current!.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [x, y, path]);

  useEffect(() => {
    const outside = (e: Event) => { if (!box.current?.contains(e.target as Node)) onClose(); };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); onClose(); }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      e.stopPropagation();
      const all = [...box.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const at = all.indexOf(document.activeElement as HTMLButtonElement);
      all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", keys, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", keys, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  return (
    <div ref={box} className="menu" role="menu" aria-label={label} style={place}
      onContextMenu={(e) => e.preventDefault()}>
      {parent && (
        <button type="button" className="menu-back" onClick={() => setPath(null)}>
          <ChevronLeft size={15} />{parent.label}
        </button>
      )}
      {shown.map((e, i) => !e ? null : e === "separator" ? <hr key={i} /> : (
        <button key={i} type="button" role={e.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={e.checked} disabled={e.disabled} className={e.danger ? "danger" : undefined}
          onClick={() => {
            if (e.items) return setPath(e.label);
            e.run?.();
            if (!e.stay) onClose();
          }}>
          <span className="menu-icon">{e.checked ? <Check size={15} /> : e.icon}</span>
          <span>{e.label}</span>
          {e.items ? <ChevronRight size={14} /> : e.hint ? <kbd>{e.hint}</kbd> : null}
        </button>
      ))}
    </div>
  );
}
