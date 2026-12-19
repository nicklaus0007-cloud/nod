import type { ReactNode } from "react";
import {
  CircleCheck, CircleDashed, Clock, Gauge, LayoutGrid, ListOrdered, Moon, Network, PauseCircle, Pencil,
  Plus, PlugZap, Settings, Sun, Trash2,
} from "lucide-react";
import { CATEGORIES, bytes, clock, customKey, queueText, rate } from "../format";
import type { OpenDmConfig, WeeklyWindow } from "../types";
import { CategoryIcon } from "./Thumb";

export interface View { kind: "all" | "unfinished" | "finished" | "category" | "queue" | "group" | "trash"; id: string }
export const ALL: View = { kind: "all", id: "" };

interface Props {
  view: View;
  onView: (view: View) => void;
  count: (view: View) => number;
  config: OpenDmConfig | null;
  queues: WeeklyWindow[];
  groups: string[];
  held: boolean;
  samples: number[];
  activeCount: number;
  browserSeen: number;
  bridge: string;
  dark: boolean;
  onAddCategory: () => void;
  onEditCategory: (name: string) => void;
  onAddQueue: () => void;
  onEditQueue: (queue: WeeklyWindow) => void;
  onAddGroup: () => void;
  onLimit: (anchor: HTMLElement) => void;
  onTheme: () => void;
  onSettings: () => void;
}

export function Spark({ samples, height = 46 }: { samples: number[]; height?: number }) {
  const top = Math.max(1024, ...samples);
  const points = samples.map((v, i) => `${((i / (samples.length - 1)) * 300).toFixed(1)},${(height - 3 - (v / top) * (height - 8)).toFixed(1)}`);
  return (
    <svg className="spark" viewBox={`0 0 300 ${height}`} preserveAspectRatio="none" style={{ height }} aria-hidden>
      <path className="spark-area" d={`M${points.join("L")}L300,${height}L0,${height}Z`} />
      <path className="spark-line" d={`M${points.join("L")}`} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function Sidebar(p: Props) {
  const item = (view: View, label: string, icon: ReactNode, extra?: ReactNode, edit?: () => void) => {
    const active = p.view.kind === view.kind && p.view.id === view.id;
    return (
      <div className={active ? "nav-item active" : "nav-item"} key={view.kind + view.id}>
        <button type="button" aria-current={active || undefined} title={label} onClick={() => p.onView(view)}>
          {icon}<span>{label}</span><small>{extra ?? p.count(view)}</small>
        </button>
        {edit && <button type="button" className="nav-edit" title={`Modifier « ${label} »`} onClick={edit}><Pencil size={12} /></button>}
      </div>
    );
  };
  const heading = (label: string, title: string, add: () => void) => (
    <div className="nav-title"><span>{label}</span>
      <button type="button" title={title} aria-label={title} onClick={add}><Plus size={15} /></button></div>
  );
  const now = p.samples[p.samples.length - 1] ?? 0;
  const [value, unit] = rate(now).split(" ");
  const limit = p.config?.bandwidth_limit_kbps;
  const main: View = { kind: "queue", id: "" };

  return (
    <aside className="side">
      <div className="side-brand"><img src="/nod.png" alt="" /><b>NOD</b></div>
      <nav className="side-nav" aria-label="Téléchargements">
        {item(ALL, "Tous", <LayoutGrid size={16} />)}
        {item({ kind: "unfinished", id: "" }, "Non terminés", <CircleDashed size={16} />)}
        {item({ kind: "finished", id: "" }, "Terminés", <CircleCheck size={16} />)}

        {heading("Catégories", "Ajouter une catégorie", p.onAddCategory)}
        {Object.entries(CATEGORIES).map(([id, label]) => item({ kind: "category", id }, label, <CategoryIcon id={id} />))}
        {p.config?.custom_categories?.map((c) => item({ kind: "category", id: customKey(c.name) }, c.name,
          <CategoryIcon id={customKey(c.name)} />, undefined, () => p.onEditCategory(c.name)))}

        {heading("Files", "Ajouter une file horaire", p.onAddQueue)}
        {item(main, "File principale", p.held ? <PauseCircle size={16} /> : <ListOrdered size={16} />,
          <>{!p.held && p.count(main) > 0 && <i className="dot" />}{p.held ? "suspendue" : p.count(main)}</>)}
        {p.queues.map((q) => item({ kind: "queue", id: q.name }, q.name, <Clock size={16} />,
          <span title={queueText(q)}>{p.count({ kind: "queue", id: q.name }) || ""} {clock(q.start)}</span>, () => p.onEditQueue(q)))}

        {heading("Listes et sites", "Playlist, page ou site", p.onAddGroup)}
        {p.groups.map((g) => item({ kind: "group", id: g }, g, <Network size={16} />))}
        {item({ kind: "trash", id: "" }, "Corbeille", <Trash2 size={16} />)}
      </nav>

      <div className="speed-card">
        <div><span>Débit total</span><em>{p.activeCount} en cours</em></div>
        <p><strong>{value}</strong> {unit}</p>
        <Spark samples={p.samples} height={34} />
        <div>
          <button type="button" onClick={(e) => p.onLimit(e.currentTarget)}><Gauge size={13} /> Limite <b>{limit ? rate(limit * 1024) : "aucune"}</b></button>
          <span>Pic <b>{rate(Math.max(...p.samples))}</b></span>
        </div>
      </div>
      <div className="side-foot">
        <span title={`${p.bridge}\n${p.browserSeen ? "Dernier échange avec l’extension : " + new Date(p.browserSeen * 1000).toLocaleTimeString("fr-FR")
          : "L’extension ne s’est pas encore manifestée depuis l’ouverture de NOD."}`}>
          <PlugZap size={15} /><span>Navigateur {p.browserSeen ? <b className="ok">connecté</b> : /prêt|actif/.test(p.bridge) ? <b>prêt</b> : <b className="bad">à vérifier</b>}</span>
        </span>
        <button type="button" title={p.dark ? "Passer en mode clair" : "Passer en mode sombre"} onClick={p.onTheme}>
          {p.dark ? <Sun size={16} /> : <Moon size={16} />}</button>
        <button type="button" aria-label="Paramètres" title="Paramètres" onClick={p.onSettings}><Settings size={16} /></button>
      </div>
    </aside>
  );
}

export const freeText = (free?: number | null) => (free == null ? null : `${bytes(free)} libres`);
