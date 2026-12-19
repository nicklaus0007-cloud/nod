import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  ArrowDown, ArrowUp, CheckCircle2, CircleArrowDown, CircleDashed, Clock, Combine, MoreHorizontal, PauseCircle, XCircle,
} from "lucide-react";
import {
  STAGES, bytes, categoryName, categoryOf, hostOf, percent, percentText, queueText, rate, span, statusOf, when,
} from "../format";
import type { DownloadTask, OpenDmConfig } from "../types";
import { Thumb } from "./Thumb";

export type Column = "name" | "size" | "status" | "progress" | "speed" | "eta" | "added";
export const COLUMNS: { id: Column; label: string; width: string }[] = [
  { id: "name", label: "Nom", width: "minmax(190px, 1fr)" },
  { id: "size", label: "Taille", width: "84px" },
  { id: "status", label: "État", width: "148px" },
  { id: "progress", label: "Progression", width: "minmax(130px, 210px)" },
  { id: "speed", label: "Débit", width: "92px" },
  { id: "eta", label: "Restant", width: "96px" },
  { id: "added", label: "Ajouté", width: "128px" },
];
export interface Sort { by: Column; down: boolean }

const RANK = { active: 0, waiting: 1, failed: 2, completed: 3 };
const KEY: Record<Column, (t: DownloadTask) => number | string> = {
  name: (t) => t.filename.toLocaleLowerCase(),
  size: (t) => t.total_bytes ?? t.downloaded_bytes,
  status: (t) => RANK[statusOf(t.stage)],
  progress: (t) => percent(t) ?? -1,
  speed: (t) => t.speed_bps,
  eta: (t) => t.eta_seconds ?? Number.MAX_SAFE_INTEGER,
  added: (t) => Date.parse(t.created_at),
};
export function sortTasks(list: DownloadTask[], { by, down }: Sort): DownloadTask[] {
  const key = KEY[by];
  return [...list].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    const order = typeof x === "string" ? x.localeCompare(y as string, "fr", { numeric: true }) : x - (y as number);
    return (down ? -order : order) || Date.parse(b.created_at) - Date.parse(a.created_at);
  });
}

export function StatusLabel({ task, held }: { task: DownloadTask; held?: boolean }) {
  const icons = { active: CircleArrowDown, waiting: CircleDashed, completed: CheckCircle2, failed: XCircle };
  const status = statusOf(task.stage);
  const Icon = task.stage === "paused" ? PauseCircle : task.stage === "scheduled" ? Clock
    : task.stage === "assembling_and_muxing" || task.stage === "post_processing" ? Combine : icons[status];
  const text = task.stage === "queued" && held ? "File suspendue" : task.needs_refresh ? "Lien expiré" : STAGES[task.stage];
  return <span className={`status ${task.stage === "paused" ? "paused" : status}`} title={task.error ?? undefined}><Icon size={14} /><span>{text}</span></span>;
}

export function Bar({ task }: { task: DownloadTask }) {
  const value = percent(task);
  const tone = task.stage === "paused" ? "paused" : statusOf(task.stage);
  return <span className={`bar ${tone} ${value == null && tone === "active" ? "unknown" : ""}`}><i style={{ width: `${value ?? 0}%` }} /></span>;
}

/** Ligne discrète sous le nom : origine, qualité et catégorie, ou message utile. */
function detail(t: DownloadTask, config: OpenDmConfig | null): string {
  if (t.stage === "failed" && t.error) return t.error;
  if (t.stage === "scheduled") {
    return t.window ? `File « ${t.window.name} » · ${queueText(t.window)}`
      : t.scheduled_at ? `Départ le ${new Date(t.scheduled_at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}` : "";
  }
  return [hostOf(t.page_url || t.url) || hostOf(t.url), t.quality, t.quality ? null : categoryName(categoryOf(t, config))]
    .filter(Boolean).join(" · ");
}

interface RowProps {
  task: DownloadTask;
  config: OpenDmConfig | null;
  columns: Column[];
  selected: boolean;
  held: boolean;
  grid: boolean;
  template: string;
  on: React.MutableRefObject<Handlers>;
}
interface Handlers {
  select: (id: string, e: MouseEvent, toggle?: boolean) => void;
  open: (t: DownloadTask) => void;
  menu: (t: DownloadTask, x: number, y: number) => void;
}

const Row = memo(function Row({ task: t, config, columns, selected, held, grid, template, on }: RowProps) {
  const value = percent(t);
  const status = statusOf(t.stage);
  const working = status === "active";
  const dots = (
    <button type="button" className="row-more" title="Actions" aria-label={`Actions pour ${t.filename}`}
      onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); on.current.menu(t, r.right - 220, r.bottom + 4); }}>
      <MoreHorizontal size={16} />
    </button>
  );
  const check = (
    <input type="checkbox" checked={selected} aria-label={`Sélectionner ${t.filename}`} readOnly
      onClick={(e) => { e.stopPropagation(); on.current.select(t.id, e, true); }} onDoubleClick={(e) => e.stopPropagation()} />
  );
  const shared = {
    "aria-selected": selected,
    "data-id": t.id,
    onClick: (e: MouseEvent) => on.current.select(t.id, e),
    onDoubleClick: () => on.current.open(t),
    onContextMenu: (e: MouseEvent) => { e.preventDefault(); on.current.menu(t, e.clientX, e.clientY); },
  };
  const title = <b title={t.filename}>{t.priority && <ArrowUp size={13} aria-label="Prioritaire" />}{t.filename}</b>;
  const sub = detail(t, config);

  if (grid) {
    return (
      <div className="card" role="row" {...shared}>
        <Thumb task={t} config={config} large />
        {check}{dots}
        {title}
        <small title={sub}>{sub}</small>
        <Bar task={t} />
        <div><StatusLabel task={t} held={held} /><span>{working && t.speed_bps ? rate(t.speed_bps) : bytes(t.total_bytes)}</span></div>
      </div>
    );
  }
  const cells: Record<Column, React.ReactNode> = {
    name: <div className="cell-name"><Thumb task={t} config={config} /><span>{title}<small title={sub}>{sub}</small></span></div>,
    size: bytes(t.total_bytes ?? (t.downloaded_bytes || null)),
    status: <StatusLabel task={t} held={held} />,
    progress: (
      <div className="cell-progress">
        <span><b>{value == null ? "—" : percentText(value)}</b>
          <small>{status === "completed" ? bytes(t.total_bytes) : `${bytes(t.downloaded_bytes)}${t.total_bytes ? ` / ${bytes(t.total_bytes)}` : ""}`}</small></span>
        <Bar task={t} />
      </div>
    ),
    speed: working && t.speed_bps ? rate(t.speed_bps) : "—",
    eta: working ? span(t.eta_seconds) : "—",
    added: when(t.created_at),
  };
  return (
    <div className="row-item" role="row" style={{ gridTemplateColumns: template }} {...shared}>
      <div role="cell">{check}</div>
      {columns.map((c) => <div role="cell" key={c} className={`col-${c}`}>{cells[c]}</div>)}
      <div role="cell">{dots}</div>
    </div>
  );
}, (a, b) =>
  a.selected === b.selected && a.held === b.held && a.grid === b.grid && a.template === b.template && a.config === b.config &&
  a.task.updated_at === b.task.updated_at && a.task.stage === b.task.stage && a.task.priority === b.task.priority &&
  a.task.category_key === b.task.category_key && a.task.window?.name === b.task.window?.name &&
  a.task.window?.start === b.task.window?.start && a.task.window?.days === b.task.window?.days);

interface Props {
  tasks: DownloadTask[];
  config: OpenDmConfig | null;
  hidden: Column[];
  grid: boolean;
  held: boolean;
  sort: Sort;
  onSort: (sort: Sort) => void;
  selected: Set<string>;
  onSelect: (ids: Set<string>) => void;
  onOpen: (t: DownloadTask) => void;
  onMenu: (t: DownloadTask, x: number, y: number) => void;
}

export function DownloadList({ tasks, config, hidden, grid, held, sort, onSort, selected, onSelect, onOpen, onMenu }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, []);

  // Fenêtre étroite : les colonnes les moins utiles s'effacent d'abord.
  const { columns, template } = useMemo(() => {
    const narrow: Column[] = width < 420 ? ["added", "eta", "speed", "size", "progress"] : width < 600 ? ["added", "eta", "speed", "size"]
      : width < 720 ? ["added", "eta", "speed"] : width < 830 ? ["added", "eta"] : width < 960 ? ["added"] : [];
    const list = COLUMNS.filter((c) => c.id === "name" || (!hidden.includes(c.id) && !narrow.includes(c.id)));
    return { columns: list.map((c) => c.id), template: `26px ${list.map((c) => c.width).join(" ")} 30px` };
  }, [hidden, width]);

  const handlers = useRef<Handlers>(null!);
  handlers.current = {
    open: onOpen,
    menu: onMenu,
    select: (id, e, toggle) => {
      let next: Set<string>;
      const [from, to] = [tasks.findIndex((t) => t.id === anchor.current), tasks.findIndex((t) => t.id === id)];
      if (e.shiftKey && from >= 0) {
        next = new Set(tasks.slice(Math.min(from, to), Math.max(from, to) + 1).map((t) => t.id));
      } else {
        next = toggle || e.ctrlKey || e.metaKey ? new Set(selected) : new Set();
        if (!next.delete(id)) next.add(id);
        anchor.current = id;
      }
      onSelect(next);
    },
  };
  const all = tasks.length > 0 && tasks.every((t) => selected.has(t.id));

  return (
    <div className="list" ref={box} onClick={(e) => { if (e.target === e.currentTarget) onSelect(new Set()); }}>
      {grid ? (
        <div className="cards" role="table" aria-label="Téléchargements">
          {tasks.map((t) => <Row key={t.id} task={t} config={config} columns={columns} template="" grid held={held}
            selected={selected.has(t.id)} on={handlers} />)}
        </div>
      ) : (
        <div role="table" aria-label="Téléchargements" aria-rowcount={tasks.length}>
          <div className="row-head" role="row" style={{ gridTemplateColumns: template }}>
            <div role="columnheader"><input type="checkbox" checked={all} aria-label="Tout sélectionner"
              onChange={() => onSelect(all ? new Set() : new Set(tasks.map((t) => t.id)))} /></div>
            {columns.map((c) => (
              <div role="columnheader" key={c} className={`col-${c}`} aria-sort={sort.by === c ? (sort.down ? "descending" : "ascending") : undefined}>
                <button type="button" onClick={() => onSort({ by: c, down: sort.by === c ? !sort.down : c !== "name" && c !== "status" })}>
                  {COLUMNS.find((x) => x.id === c)!.label}
                  {sort.by === c && (sort.down ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
                </button>
              </div>
            ))}
            <div role="columnheader" aria-label="Actions" />
          </div>
          {tasks.map((t) => <Row key={t.id} task={t} config={config} columns={columns} template={template} grid={false} held={held}
            selected={selected.has(t.id)} on={handlers} />)}
        </div>
      )}
    </div>
  );
}
