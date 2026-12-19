import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp, Eraser, Clipboard, ClipboardCheck, Clock, Columns3, Copy, ExternalLink, FolderOpen, Gauge, Globe,
  Info, LayoutGrid, List, ListOrdered, ListPlus, ListStart, ListX, Lock, MoreHorizontal, Palette, Pause,
  PictureInPicture2, Play, Plus, RefreshCw, RotateCcw, Search, Smartphone, SquareArrowOutUpRight, Tag, Trash2, X,
} from "lucide-react";
import { version } from "../src-tauri/tauri.conf.json";
import { api, isDesktopApp } from "./api";
import { BatchDownloadModal } from "./components/BatchDownloadModal";
import { CollectModal, type CollectMode } from "./components/CollectModal";
import { DetailsPanel } from "./components/DetailsPanel";
import { COLUMNS, DownloadList, sortTasks, type Column, type Sort } from "./components/DownloadList";
import { DownloadWorkflowModal, type WorkflowStep } from "./components/DownloadWorkflowModal";
import { Menu, type MenuEntry } from "./components/Menu";
import { MobileView } from "./components/MobileView";
import { CategoryDialog, Confirm, LimitPopover, QueueDialog } from "./components/Organize";
import { PrivateVaultModal } from "./components/PrivateVaultModal";
import { SettingsModal } from "./components/SettingsModal";
import { ALL, Sidebar, freeText, type View } from "./components/Sidebar";
import { CategoryIcon } from "./components/Thumb";
import {
  CATEGORIES, bytes, canPause, canResume, categoryName, categoryOf, clock, customKey, rate, statusOf, type Status,
} from "./format";
import type {
  AfterAll, AppRelease, CustomCategory, DownloadTask, OpenDmConfig, PendingBatch, PendingIntercept, Snapshot,
  ToolStatus, WeeklyWindow,
} from "./types";

const AFTER_ALL: Record<AfterAll, string> = {
  nothing: "À la fin : ne rien faire",
  sleep: "À la fin : mettre en veille",
  shutdown: "À la fin : éteindre le PC",
  quit: "À la fin : quitter NOD",
};
const TABS: { id: Status | "all"; label: string }[] = [
  { id: "all", label: "Tous" }, { id: "active", label: "En cours" }, { id: "waiting", label: "En attente" },
  { id: "completed", label: "Terminés" }, { id: "failed", label: "Échecs" },
];
const LINK = /(?:https?:\/\/|magnet:\?)[^\s"'<>]+/gi;

/** Valeur gardée d'une ouverture à l'autre. */
function useStored<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "") as T;
    } catch {
      return initial;
    }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value]);
  return [value, setValue] as const;
}

const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")));
const inQueue = (t: DownloadTask, name: string) => t.stage !== "completed" && (t.window?.name ?? "") === name;
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Prochaine ouverture d'une file horaire, ou `null` si elle est ouverte maintenant. */
function nextStart(w: WeeklyWindow, now = new Date()): Date | null {
  const minute = now.getHours() * 60 + now.getMinutes();
  const today = (now.getDay() + 6) % 7;
  const on = (day: number) => Boolean(w.days & (1 << ((day + 7) % 7)));
  const open = w.start < w.end ? on(today) && minute >= w.start && minute < w.end
    : (on(today) && minute >= w.start) || (on(today - 1) && minute < w.end);
  if (open) return null;
  for (let i = 0; i < 8; i++) {
    if (!on(today + i) || (i === 0 && minute >= w.start)) continue;
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, 0, w.start);
  }
  return null;
}

type Popup =
  | { kind: "task"; x: number; y: number }
  | { kind: "columns" | "more" | "limit"; x: number; y: number };
type Dialog =
  | { kind: "queue"; initial?: WeeklyWindow; ids?: string[] }
  | { kind: "category"; initial?: CustomCategory }
  | { kind: "purge"; ids: string[] }
  | { kind: "files"; tasks: DownloadTask[] };

export function App() {
  const [snap, setSnap] = useState<Snapshot>({ tasks: [], after_all: { action: "nothing" }, bridge: "", browser_seen: 0, held: false });
  const [online, setOnline] = useState(true);
  const [config, setConfig] = useState<OpenDmConfig | null>(null);
  const [tools, setTools] = useState<ToolStatus | null>(null);
  const [release, setRelease] = useState<AppRelease | null>(null);
  const [samples, setSamples] = useState<number[]>(() => Array(60).fill(0));
  const history = useRef(new Map<string, number[]>());

  const [view, setView] = useState<View>(ALL);
  const [tab, setTab] = useState<Status | "all">("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sort, setSort] = useStored<Sort>("nod-sort", { by: "added", down: true });
  const [hiddenColumns, setHiddenColumns] = useStored<Column[]>("nod-columns", []);
  const [grid, setGrid] = useStored("nod-grid", false);
  const [panelOpen, setPanelOpen] = useStored("nod-panel", true);

  const [workflow, setWorkflow] = useState<{
    step: WorkflowStep; taskId?: string | null; intercept?: PendingIntercept | null; url?: string;
  } | null>(null);
  const [collect, setCollect] = useState<{ mode?: CollectMode; url?: string; batch?: PendingBatch } | null>(null);
  const [batch, setBatch] = useState<string | null>(null);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean; undo?: () => void } | null>(null);
  const [dropping, setDropping] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showVault, setShowVault] = useState(false);
  const [mobile, setMobile] = useState(() => /android/i.test(navigator.userAgent));
  const searchBox = useRef<HTMLInputElement>(null);

  const [privateIds, setPrivateIds] = useStored<string[]>("opendm-private-ids", []);
  const privateRef = useRef(privateIds);
  privateRef.current = privateIds;
  const togglePrivate = (id: string) =>
    setPrivateIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const [clipboardWatch, setClipboardWatch] = useStored("opendm-clipwatch", false);
  const [theme, setTheme] = useState(() => localStorage.getItem("opendm-theme") || "flux");
  const [mode, setMode] = useState(() => localStorage.getItem("opendm-mode") || "dark");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.mode = mode;
    localStorage.setItem("opendm-theme", theme);
    localStorage.setItem("opendm-mode", mode);
  }, [theme, mode]);

  const fail = useCallback((e: unknown) => setNotice({ text: text(e), bad: true }), []);
  const closePopup = useCallback(() => setPopup(null), []);
  const closeWorkflow = useCallback(() => setWorkflow(null), []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), notice.bad ? 9000 : 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  // ---- État du moteur ----
  const refresh = useCallback(async () => {
    try {
      const next = await api.snapshot();
      setSnap(next);
      setOnline(true);
      const hidden = new Set(privateRef.current);
      let total = 0;
      const live = new Map<string, number[]>();
      for (const t of next.tasks) {
        if (!hidden.has(t.id) && !t.trashed_at) total += t.speed_bps || 0;
        const before = history.current.get(t.id);
        if (statusOf(t.stage) === "active") live.set(t.id, [...(before ?? []), t.speed_bps].slice(-160));
        else if (before) live.set(t.id, before);
      }
      history.current = live;
      setSamples((prev) => [...prev.slice(1), total]);
      if (isDesktopApp()) {
        const list = await api.takeBatch();
        if (list) setCollect({ batch: list });
      } else {
        // Dans l'application, chaque capture ouvre sa propre fenêtre (côté Rust).
        const pending = await api.takePendingIntercept();
        if (pending) setWorkflow({ step: "confirm", intercept: pending });
      }
    } catch {
      setOnline(false);
    }
  }, []);

  useEffect(() => {
    api.getToolStatus().then(setTools).catch(() => {});
    api.getConfig().then((cfg) => {
      setConfig(cfg);
      if (isDesktopApp() && cfg.auto_update_tools) api.checkAppUpdate().then(setRelease).catch(() => {});
    }).catch(() => {});
    let closed = false;
    let timer = 0;
    const loop = async () => {
      await refresh();
      if (!closed) timer = window.setTimeout(loop, 750);
    };
    void loop();
    return () => { closed = true; clearTimeout(timer); };
  }, [refresh]);

  const patch = async (change: Partial<OpenDmConfig>) => {
    setConfig(await api.patchConfig(change));
    await refresh();
  };

  // ---- Liens copiés ou déposés ----
  const lastCopied = useRef("");
  useEffect(() => {
    if (!clipboardWatch) return;
    const check = async () => {
      try {
        const copied = (await navigator.clipboard.readText()).trim();
        if (!/^https?:\/\/\S+$/.test(copied) || copied === lastCopied.current) return;
        lastCopied.current = copied;
        const probe = await api.probeUrl(copied);
        setWorkflow({ step: "confirm", intercept: {
          id: crypto.randomUUID(), url: copied, filename: probe.filename, probe, created_at: new Date().toISOString(),
        } });
      } catch {
        // Presse-papiers vide, interdit ou lien illisible.
      }
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [clipboardWatch]);

  // Liens, fichiers .torrent ou listes .txt déposés dans la fenêtre.
  useEffect(() => {
    const wanted = (e: DragEvent) =>
      [...(e.dataTransfer?.types ?? [])].some((t) => ["Files", "text/uri-list", "text/plain"].includes(t));
    const over = (e: DragEvent) => {
      if (!wanted(e)) return;
      e.preventDefault(); // sinon la fenêtre ouvrirait le lien
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDropping(true);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setDropping(false); };
    const drop = async (e: DragEvent) => {
      setDropping(false);
      if (!wanted(e) || !e.dataTransfer) return;
      // Un texte glissé dans un champ de saisie garde son effet habituel.
      const field = (e.target as Element | null)?.closest?.("input, textarea");
      if (field && !e.dataTransfer.files.length) return;
      e.preventDefault();
      let found = e.dataTransfer.getData("text/uri-list").replace(/^#.*$/gm, "") || e.dataTransfer.getData("text/plain");
      try {
        for (const file of [...e.dataTransfer.files]) {
          if (/\.torrent$/i.test(file.name)) await api.importTorrent(new Uint8Array(await file.arrayBuffer()));
          else if (/\.(txt|url|csv|html?)$/i.test(file.name) && file.size < 5e6) found += "\n" + (await file.text());
        }
      } catch (error) {
        fail("Torrent illisible : " + text(error));
      }
      const links = [...new Set(found.match(LINK) ?? [])];
      if (links.length === 1) setWorkflow({ step: "select", url: links[0] });
      else if (links.length) setBatch(links.join("\n"));
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [fail]);

  // ---- Listes affichées ----
  const { tasks: everything, held } = snap;
  const { live, trash } = useMemo(() => {
    const hidden = new Set(privateIds);
    const open = everything.filter((t) => !hidden.has(t.id));
    return { live: open.filter((t) => !t.trashed_at), trash: open.filter((t) => t.trashed_at) };
  }, [everything, privateIds]);
  const queues = useMemo(() => {
    const list = [...(config?.queues ?? [])];
    for (const t of live) {
      if (t.window && t.stage !== "completed" && !list.some((q) => q.name === t.window!.name)) list.push(t.window);
    }
    return list;
  }, [config, live]);
  const groups = useMemo(() => [...new Set(live.map((t) => t.group).filter(Boolean) as string[])], [live]);

  const tasksOf = useCallback((v: View): DownloadTask[] => {
    switch (v.kind) {
      case "trash": return trash;
      case "unfinished": return live.filter((t) => t.stage !== "completed");
      case "finished": return live.filter((t) => t.stage === "completed");
      case "category": return live.filter((t) => categoryOf(t, config) === v.id);
      case "queue": return live.filter((t) => inQueue(t, v.id));
      case "group": return live.filter((t) => t.group === v.id);
      default: return live;
    }
  }, [live, trash, config]);
  const inTrash = view.kind === "trash";
  const viewed = useMemo(() => tasksOf(view), [tasksOf, view]);
  const needle = query.trim().toLocaleLowerCase();
  const shown = useMemo(() => sortTasks(viewed.filter((t) =>
    (tab === "all" || statusOf(t.stage) === tab) &&
    (!needle || `${t.filename} ${t.url} ${t.page_url ?? ""}`.toLocaleLowerCase().includes(needle))), sort),
  [viewed, tab, needle, sort]);

  // La sélection suit ce qui reste affiché.
  const picked = useMemo(() => shown.filter((t) => selected.has(t.id)), [shown, selected]);
  const current = picked.length === 1 ? picked[0] : null;
  const choose = (v: View) => { setView(v); setTab("all"); setSelected(new Set()); };
  const title = view.kind === "category" ? categoryName(view.id)
    : view.kind === "queue" ? view.id || "File principale"
    : view.kind === "group" ? view.id
    : { all: "Tous les téléchargements", unfinished: "Non terminés", finished: "Terminés", trash: "Corbeille" }[view.kind];
  const working = live.filter((t) => statusOf(t.stage) === "active");
  const size = viewed.reduce((sum, t) => sum + (t.total_bytes ?? t.downloaded_bytes), 0);

  // ---- Actions ----
  const apply = useCallback(async (list: DownloadTask[], work: (t: DownloadTask) => Promise<unknown>, done?: string, undo?: () => void) => {
    const errors: string[] = [];
    for (const t of list) await work(t).catch((e) => errors.push(`${t.filename} : ${text(e)}`));
    if (errors.length) setNotice({ text: errors[0] + (errors.length > 1 ? ` (et ${errors.length - 1} autre(s))` : ""), bad: true });
    else if (done) setNotice({ text: done, undo });
    await refresh();
  }, [refresh]);

  const resume = (list: DownloadTask[]) => apply(list.filter(canResume),
    (t) => (t.needs_refresh ? api.refreshLink(t.id) : api.resumeDownload(t.id)));
  const pause = (list: DownloadTask[]) => apply(list.filter(canPause), (t) => api.pauseDownload(t.id));
  const toTrash = (list: DownloadTask[], withFile = false) => {
    if (!list.length) return;
    setSelected(new Set());
    return apply(list, (t) => api.trashDownload(t.id, withFile), `${plural(list.length, "élément")} à la corbeille.`,
      withFile ? undefined : () => void apply(list, (t) => api.restoreDownload(t.id)));
  };
  const moveTo = (list: DownloadTask[], window: WeeklyWindow | null) =>
    apply(list.filter((t) => t.stage !== "completed"), (t) => api.setTaskQueue(t.id, window),
      `Déplacé vers ${window ? `« ${window.name} »` : "la file principale"}.`);
  const open = (t: DownloadTask) => {
    if (inTrash) return;
    if (t.stage === "completed") api.openPath(t.output_path).catch(fail);
    else setWorkflow({ step: "progress", taskId: t.id });
  };
  const copy = (value: string, what: string) =>
    navigator.clipboard.writeText(value).then(() => setNotice({ text: `${what} : copié.` }), fail);
  const again = (t: DownloadTask) => apply([t], () => api.startDownload({
    url: t.url, filename: t.filename, output_dir: folderOf(t.output_path), segments: t.segments, deferred: true,
    content_type: t.content_type, format_id: t.selected_format ?? undefined, target_container: t.target_container ?? undefined,
    referrer: t.referrer ?? undefined, user_agent: t.user_agent ?? undefined, cookies: t.cookies ?? undefined,
    page_url: t.page_url ?? undefined, download_subtitles: t.download_subtitles, embed_chapters: t.embed_chapters,
    sponsorblock: t.sponsorblock ?? undefined, torrent_files: t.torrent_files ?? undefined, group: t.group ?? undefined,
    category_key: t.category_key ?? undefined, thumbnail: t.thumbnail ?? undefined,
    duration_seconds: t.duration_seconds ?? undefined, quality: t.quality ?? undefined,
  }), "Téléchargement relancé.");

  // Clavier : recherche, sélection, ouverture et suppression.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (document.querySelector(".modal, .menu")) return;
    const key = e.key.toLowerCase();
    if (e.ctrlKey && (key === "k" || key === "f")) {
      e.preventDefault();
      searchBox.current?.select();
      return;
    }
    if ((e.target as Element).closest?.("input:not([type=checkbox]), select, textarea")) {
      if (key === "escape" && e.target === searchBox.current) { setQuery(""); searchBox.current?.blur(); }
      return;
    }
    if (e.ctrlKey && key === "a") {
      e.preventDefault();
      setSelected(new Set(shown.map((t) => t.id)));
    } else if (key === "delete" && picked.length) {
      if (inTrash) setDialog({ kind: "purge", ids: picked.map((t) => t.id) });
      else void toTrash(picked);
    } else if (key === "escape") setSelected(new Set());
    else if (key === "enter" && current && !(e.target as Element).closest?.("button")) open(current);
    else if ((key === "arrowdown" || key === "arrowup") && shown.length) {
      e.preventDefault();
      const at = shown.findIndex((t) => t.id === picked[picked.length - 1]?.id);
      const next = shown[Math.max(0, Math.min(shown.length - 1, at < 0 ? 0 : at + (key === "arrowdown" ? 1 : -1)))];
      setSelected(new Set([next.id]));
      document.querySelector(`[data-id="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
    }
  };
  useEffect(() => {
    const listen = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  // ---- Menus ----
  const taskMenu = (): MenuEntry[] => {
    const list = picked;
    const one = list.length === 1 ? list[0] : null;
    if (!list.length) return [];
    if (inTrash) return [
      { label: "Restaurer", icon: <RotateCcw size={15} />, run: () => void apply(list, (t) => api.restoreDownload(t.id), "Restauré.") },
      { label: "Supprimer définitivement", icon: <Trash2 size={15} />, danger: true, hint: "Suppr",
        run: () => setDialog({ kind: "purge", ids: list.map((t) => t.id) }) },
    ];
    const todo = list.filter((t) => t.stage !== "completed");
    const prior = list.every((t) => t.priority);
    const key = one?.category_key ?? null;
    return [
      one && one.stage === "completed" && { label: "Ouvrir", icon: <SquareArrowOutUpRight size={15} />, hint: "Entrée", run: () => open(one) },
      one && one.stage !== "completed" && { label: "Fenêtre de suivi", icon: <Info size={15} />, hint: "Entrée", run: () => open(one) },
      one && { label: "Ouvrir le dossier", icon: <FolderOpen size={15} />, run: () => void api.revealPath(one.output_path).catch(fail) },
      list.some(canResume) && { label: one?.needs_refresh ? "Rafraîchir le lien" : "Reprendre",
        icon: one?.needs_refresh ? <RefreshCw size={15} /> : <Play size={15} />, run: () => void resume(list) },
      list.some(canPause) && { label: "Mettre en pause", icon: <Pause size={15} />, run: () => void pause(list) },
      "separator",
      todo.length > 0 && { label: "Prioritaire", icon: <ArrowUp size={15} />, checked: prior,
        run: () => void apply(todo, (t) => api.setTaskPriority(t.id, !prior)) },
      todo.length > 0 && { label: "Déplacer vers la file", icon: <ListOrdered size={15} />, items: [
        { label: "File principale", icon: <ListOrdered size={15} />, run: () => void moveTo(todo, null) },
        ...queues.map((q) => ({ label: q.name, icon: <Clock size={15} />, hint: clock(q.start), run: () => void moveTo(todo, q) })),
        "separator" as const,
        { label: "Nouvelle file…", icon: <Plus size={15} />, run: () => setDialog({ kind: "queue", ids: todo.map((t) => t.id) }) },
      ] },
      { label: "Catégorie", icon: <Tag size={15} />, items: [
        { label: "Automatique", checked: one ? key === null : undefined, run: () => void apply(list, (t) => api.setTaskCategory(t.id, null)) },
        ...[...Object.keys(CATEGORIES), ...(config?.custom_categories ?? []).map((c) => customKey(c.name))].map((id) => ({
          label: categoryName(id), icon: <CategoryIcon id={id} size={15} />, checked: one ? key === id : undefined,
          run: () => void apply(list, (t) => api.setTaskCategory(t.id, id)),
        })),
      ] },
      "separator",
      { label: one ? "Copier le lien" : "Copier les liens", icon: <Copy size={15} />, run: () => void copy(list.map((t) => t.url).join("\n"), "Lien") },
      one && !one.url.startsWith("magnet:") && { label: "Ouvrir la page d’origine", icon: <ExternalLink size={15} />,
        run: () => void api.openSourcePage(one.id).catch(fail) },
      one && { label: "Télécharger à nouveau", icon: <RefreshCw size={15} />, run: () => void again(one) },
      { label: "Déplacer vers le coffre privé", icon: <Lock size={15} />, run: () => { list.forEach((t) => togglePrivate(t.id)); setSelected(new Set()); } },
      "separator",
      { label: "Supprimer", icon: <Trash2 size={15} />, hint: "Suppr", run: () => void toTrash(list) },
      list.some((t) => t.stage === "completed") && { label: "Supprimer aussi le fichier…", icon: <Trash2 size={15} />, danger: true,
        run: () => setDialog({ kind: "files", tasks: list }) },
    ];
  };
  const columnMenu: MenuEntry[] = COLUMNS.filter((c) => c.id !== "name").map((c) => ({
    label: c.label, stay: true, checked: !hiddenColumns.includes(c.id),
    run: () => setHiddenColumns((h) => (h.includes(c.id) ? h.filter((x) => x !== c.id) : [...h, c.id])),
  }));
  const moreMenu: MenuEntry[] = [
    { label: "Surveiller le presse-papiers", icon: clipboardWatch ? <ClipboardCheck size={15} /> : <Clipboard size={15} />,
      checked: clipboardWatch, run: () => setClipboardWatch(!clipboardWatch) },
    { label: "Coffre privé", icon: <Lock size={15} />, run: () => setShowVault(true) },
    "separator",
    { label: "Palette Bleu NOD", icon: <Palette size={15} />, checked: theme === "flux", run: () => setTheme("flux") },
    { label: "Palette Nordique", icon: <Palette size={15} />, checked: theme === "nordic", run: () => setTheme("nordic") },
    { label: "Vue mobile", icon: <Smartphone size={15} />, run: () => setMobile(true) },
  ];
  const below = (el: HTMLElement, kind: "columns" | "more" | "limit") => {
    const r = el.getBoundingClientRect();
    setPopup({ kind, x: r.left, y: r.bottom + 6 });
  };
  const tool = (label: string, icon: ReactNode, run: (el: HTMLElement) => void, disabled = false, pressed?: boolean) => (
    <button type="button" className="tool" title={label} aria-label={label} aria-pressed={pressed} disabled={disabled}
      onClick={(e) => run(e.currentTarget)}>{icon}</button>
  );

  // ---- Barre d'état ----
  const next = queues.filter((q) => live.some((t) => inQueue(t, q.name)))
    .map((q) => ({ q, at: nextStart(q) })).filter((x) => x.at).sort((a, b) => +a.at! - +b.at!)[0];
  const limit = config?.bandwidth_limit_kbps;
  const queued = live.filter((t) => t.stage === "queued").length;
  const desktop = isDesktopApp();
  const acted = picked.length ? picked : shown;
  const empty = !shown.length;

  if (mobile) {
    return (
      <div className="app-shell">
        {!/android/i.test(navigator.userAgent) &&
          <button className="btn mobile-back" onClick={() => setMobile(false)}><X size={14} /> Quitter la vue mobile</button>}
        <MobileView tasks={live.concat(everything.filter((t) => privateIds.includes(t.id) && !t.trashed_at))} config={config}
          privateIds={privateIds} onTogglePrivate={togglePrivate} onOpenVault={() => setShowVault(true)}
          onOpenSettings={() => setShowSettings(true)} onRefresh={refresh}
          onOpenWorkflowConfirm={(probe, url, formatId, ext) => setWorkflow({ step: "confirm", intercept: {
            id: crypto.randomUUID(), url, filename: probe.filename, format_id: formatId, target_container: ext, probe,
            created_at: new Date().toISOString() } })}
          onOpenTaskModal={(t) => setWorkflow({ step: t.stage === "completed" ? "complete" : "progress", taskId: t.id })} />
        {modals()}
      </div>
    );
  }

  function modals() {
    return (
      <>
        {workflow && <DownloadWorkflowModal initialStep={workflow.step} initialTaskId={workflow.taskId}
          initialIntercept={workflow.intercept} initialUrl={workflow.url} queues={config?.queues ?? []}
          onCollect={(url) => { setWorkflow(null); setCollect({ mode: "playlist", url }); }}
          onStarted={mobile ? undefined : (t) => { choose(ALL); setSelected(new Set([t.id])); }}
          defaultDownloadDir={config?.download_dir ?? "./NOD"} defaultSegments={config?.default_segments ?? 8}
          onClose={closeWorkflow} onTasksChanged={refresh} />}
        {batch !== null && <BatchDownloadModal defaultDownloadDir={config?.download_dir ?? "./NOD"}
          defaultSegments={config?.default_segments ?? 8} initialText={batch} queues={config?.queues ?? []}
          onClose={() => setBatch(null)} onBatchStarted={refresh} />}
        {collect && <CollectModal key={collect.batch ? collect.batch.url : collect.url ?? "nouveau"} {...collect}
          defaultDownloadDir={config?.download_dir ?? "./NOD"} onClose={() => setCollect(null)} onStarted={refresh} />}
        {dialog?.kind === "queue" && <QueueDialog initial={dialog.initial} onClose={() => setDialog(null)}
          onSave={async (q) => {
            const old = dialog.initial;
            const list = config?.queues ?? [];
            const known = old && list.some((x) => x.name === old.name);
            await patch({ queues: known ? list.map((x) => (x.name === old.name ? q : x)) : [...list, q] });
            const ids = old ? live.filter((t) => inQueue(t, old.name)).map((t) => t.id) : dialog.ids ?? [];
            for (const id of ids) await api.setTaskQueue(id, q);
            await refresh();
            if (old && view.kind === "queue" && view.id === old.name) choose({ kind: "queue", id: q.name });
          }}
          onDelete={dialog.initial && (async () => {
            const { name } = dialog.initial!;
            const left = live.filter((t) => inQueue(t, name)).length;
            if (left) throw new Error(`Déplacez d’abord ${plural(left, "fichier")} vers une autre file.`);
            await patch({ queues: (config?.queues ?? []).filter((q) => q.name !== name) });
            if (view.kind === "queue" && view.id === name) choose(ALL);
          })} />}
        {dialog?.kind === "category" && <CategoryDialog initial={dialog.initial} onClose={() => setDialog(null)}
          onSave={async (c) => {
            const old = dialog.initial;
            const list = config?.custom_categories ?? [];
            await patch({ custom_categories: old ? list.map((x) => (x.name === old.name ? c : x)) : [...list, c] });
            if (old && old.name !== c.name) {
              for (const t of everything) {
                if (t.category_key === customKey(old.name)) await api.setTaskCategory(t.id, customKey(c.name));
              }
              await refresh();
            }
            choose({ kind: "category", id: customKey(c.name) });
          }}
          onDelete={dialog.initial && (async () => {
            await patch({ custom_categories: (config?.custom_categories ?? []).filter((c) => c.name !== dialog.initial!.name) });
            choose(ALL);
          })} />}
        {dialog?.kind === "purge" && <Confirm title="Supprimer définitivement" action="Supprimer" onClose={() => setDialog(null)}
          onConfirm={() => {
            const ids = new Set(dialog.ids);
            setSelected(new Set());
            void apply(trash.filter((t) => ids.has(t.id)), (t) => api.removeDownload(t.id), "Supprimé définitivement.");
          }}>
          {plural(dialog.ids.length, "élément")} {dialog.ids.length > 1 ? "quitteront" : "quittera"} NOD, avec les données
          incomplètes. Les fichiers terminés restent sur le disque. Cette action est irréversible.
        </Confirm>}
        {dialog?.kind === "files" && <Confirm title="Supprimer aussi le fichier" action="Supprimer" onClose={() => setDialog(null)}
          onConfirm={() => void toTrash(dialog.tasks, true)}>
          {dialog.tasks.length === 1 ? `« ${dialog.tasks[0].filename} » ira` : `${plural(dialog.tasks.length, "fichier")} iront`} dans
          la corbeille de Windows et dans celle de NOD.
        </Confirm>}
        {showVault && <PrivateVaultModal privateIds={privateIds} tasks={everything.filter((t) => !t.trashed_at)}
          onTogglePrivate={togglePrivate} onClose={() => setShowVault(false)} />}
        {showSettings && <SettingsModal release={release} onRelease={setRelease} onClose={() => setShowSettings(false)}
          onSaved={(newTools, newConfig) => { setTools(newTools); setConfig(newConfig); }} />}
        {dropping && <div className="drop-hint">Déposez vos liens ou fichiers .torrent</div>}
        {snap.after_all.remaining != null && (
          <div className="modal-backdrop">
            <div className="modal" role="alertdialog" aria-label="Action de fin">
              <div className="modal-header"><span>Tous les téléchargements sont terminés</span></div>
              <p>{snap.after_all.action === "shutdown" ? "Le PC s’éteindra"
                : snap.after_all.action === "sleep" ? "Le PC se mettra en veille" : "NOD se fermera"} dans{" "}
                <strong>{snap.after_all.remaining} s</strong>.</p>
              <button className="btn btn-primary" autoFocus onClick={() => {
                setSnap((s) => ({ ...s, after_all: { action: "nothing" } }));
                void api.setAfterAll("nothing");
              }}>Annuler</button>
            </div>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="app-shell desk">
      <Sidebar view={view} onView={choose} count={(v) => tasksOf(v).length} config={config} queues={queues} groups={groups}
        held={held} samples={samples} activeCount={working.length} browserSeen={snap.browser_seen} bridge={snap.bridge}
        dark={mode === "dark"}
        onAddCategory={() => setDialog({ kind: "category" })}
        onEditCategory={(name) => setDialog({ kind: "category", initial: config?.custom_categories?.find((c) => c.name === name) })}
        onAddQueue={() => setDialog({ kind: "queue" })} onEditQueue={(q) => setDialog({ kind: "queue", initial: q })}
        onAddGroup={() => setCollect({})}
        onLimit={(el) => { const r = el.getBoundingClientRect(); setPopup({ kind: "limit", x: r.left, y: r.top - 210 }); }}
        onTheme={() => setMode(mode === "dark" ? "light" : "dark")} onSettings={() => setShowSettings(true)} />

      <div className="stage">
        <div className="tools" role="toolbar" aria-label="Actions">
          <button type="button" className="btn btn-primary" onClick={() => setWorkflow({ step: "select" })}><Plus size={16} /> Ajouter une URL</button>
          {desktop && tool("Playlist ou site", <Globe size={17} />, () => setCollect({}))}
          {tool("Ajouter un lot de liens", <ListPlus size={17} />, () => setBatch(""))}
          <i />
          {inTrash ? <>
            {tool("Restaurer", <RotateCcw size={17} />, () => void apply(picked, (t) => api.restoreDownload(t.id), "Restauré."), !picked.length)}
            {tool("Supprimer définitivement", <Trash2 size={17} />, () => setDialog({ kind: "purge", ids: picked.map((t) => t.id) }), !picked.length)}
            {tool("Vider la corbeille", <Eraser size={17} />, () => setDialog({ kind: "purge", ids: trash.map((t) => t.id) }), !trash.length)}
          </> : <>
            {tool(picked.length ? "Reprendre la sélection" : "Tout reprendre", <Play size={17} />, () => void resume(acted), !acted.some(canResume))}
            {tool(picked.length ? "Mettre la sélection en pause" : "Tout mettre en pause", <Pause size={17} />, () => void pause(acted), !acted.some(canPause))}
            {tool("Supprimer la sélection", <Trash2 size={17} />, () => void toTrash(picked), !picked.length)}
            {tool("Retirer les fichiers terminés de la liste", <Eraser size={17} />, () =>
              void toTrash(viewed.filter((t) => t.stage === "completed")), !viewed.some((t) => t.stage === "completed"))}
          </>}
          <i />
          {desktop && <>
            {tool(held ? "Démarrer la file" : "Suspendre la file : les transferts en cours se terminent",
              held ? <ListStart size={17} /> : <ListX size={17} />, () => void patch({ queue_held: !held }).catch(fail), false, held)}
            {tool("Nouvelle file horaire", <Clock size={17} />, () => setDialog({ kind: "queue" }))}
            {tool("Limite de débit", <Gauge size={17} />, (el) => below(el, "limit"), false, Boolean(limit))}
            {tool("Mini-fenêtre", <PictureInPicture2 size={17} />, () => void api.showMonitor().catch(fail))}
          </>}
          {tool("Autres options", <MoreHorizontal size={17} />, (el) => below(el, "more"))}
          <label className="search"><Search size={15} />
            <input ref={searchBox} type="search" aria-label="Rechercher un fichier" placeholder="Rechercher" value={query}
              onChange={(e) => setQuery(e.target.value)} /><kbd>Ctrl K</kbd></label>
        </div>

        <div className="heading">
          <div><h1>{title}</h1>
            <p>{plural(viewed.length, "élément")}{working.length && !inTrash ? ` · ${viewed.filter((t) => statusOf(t.stage) === "active").length} en cours` : ""} · {bytes(size)}
              {picked.length > 1 && <b> · {picked.length} sélectionnés</b>}</p></div>
          {inTrash ? <small>Vidée automatiquement après 30 jours</small> : (
            <div className="tabbar" role="tablist" aria-label="État">
              {TABS.map((t) => {
                const n = t.id === "all" ? viewed.length : viewed.filter((x) => statusOf(x.stage) === t.id).length;
                return <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
                  {t.label} <small>{n}</small></button>;
              })}
            </div>)}
          {tool(grid ? "Afficher en liste" : "Afficher en vignettes", grid ? <List size={17} /> : <LayoutGrid size={17} />, () => setGrid(!grid))}
          {tool("Choisir les colonnes", <Columns3 size={17} />, (el) => below(el, "columns"), grid)}
        </div>

        {empty ? (
          <div className="empty-state">
            {!needle && tab === "all" && <img src="/nod.png" className="empty-logo" alt="" />}
            <h1>{needle ? "Aucun résultat" : tab !== "all" ? "Rien dans cet état" : inTrash ? "La corbeille est vide"
              : view.kind === "all" ? "Prêt à télécharger" : "Rien ici pour l’instant"}</h1>
            {needle || tab !== "all" ? <button className="btn" onClick={() => { setQuery(""); setTab("all"); }}>Tout afficher</button>
              : inTrash ? <p>Un élément supprimé reste ici 30 jours. Vous pouvez le restaurer.</p>
              : view.kind === "all" ? <>
                <p>Ajoutez ou déposez un lien ici, ou lancez un téléchargement depuis l’extension NOD.</p>
                <button className="btn btn-primary" onClick={() => setWorkflow({ step: "select" })}><Plus size={16} /> Ajouter une URL</button></>
              : view.kind === "queue" ? <p>Clic droit sur un téléchargement, puis « Déplacer vers la file ».</p> : null}
          </div>
        ) : (
          <DownloadList tasks={shown} config={config} hidden={hiddenColumns} grid={grid} held={held} sort={sort} onSort={setSort}
            selected={selected} onSelect={setSelected} onOpen={open}
            onMenu={(t, x, y) => {
              if (!selected.has(t.id)) setSelected(new Set([t.id]));
              setPopup({ kind: "task", x, y });
            }} />
        )}
        {current && !inTrash && <DetailsPanel key={current.id} task={current} config={config} open={panelOpen} onOpen={setPanelOpen}
          samples={history.current.get(current.id) ?? []} onCopy={copy}
          onDetach={() => setWorkflow({ step: current.stage === "completed" ? "complete" : "progress", taskId: current.id })} />}

        <footer className="statusbar">
          {!online ? <b className="bad">NOD est hors ligne. Ouvrez l’application pour vous connecter.</b> : <>
            <span>↓ <b>{rate(samples[samples.length - 1])}</b></span>
            <span>{working.length} en cours, {queued} en file</span>
            {held && <span className="warn">File suspendue</span>}
            {next && <span>« {next.q.name} » à {clock(next.q.start)}{next.at!.toDateString() !== new Date().toDateString()
              ? ` (${next.at!.toLocaleDateString("fr-FR", { weekday: "short" })})` : ""}</span>}
            {limit ? <span>Limite {rate(limit * 1024)}</span> : null}
            <span title={config?.download_dir}>{freeText(snap.free_bytes)}</span>
            <i />
            {tools && !tools.yt_dlp_available && <span className="warn" title="Paramètres, puis « Chercher les mises à jour »">yt-dlp manquant</span>}
            {tools && !tools.ffmpeg_available && <span className="warn" title="Paramètres, puis « Chercher les mises à jour »">FFmpeg manquant</span>}
            {release && <button type="button" className="btn" onClick={() => setShowSettings(true)}>NOD {release.version} disponible</button>}
            {desktop && <select aria-label="Action quand tout est terminé" value={snap.after_all.action}
              onChange={(e) => {
                const action = e.target.value as AfterAll;
                setSnap((s) => ({ ...s, after_all: { action } }));
                api.setAfterAll(action).catch(fail);
              }}>
              {Object.entries(AFTER_ALL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>}
            <span>NOD {version}</span>
          </>}
        </footer>
      </div>

      {popup?.kind === "task" && picked.length > 0 && <Menu x={popup.x} y={popup.y} label="Actions sur la sélection" entries={taskMenu()} onClose={closePopup} />}
      {popup?.kind === "columns" && <Menu x={popup.x} y={popup.y} label="Colonnes" entries={columnMenu} onClose={closePopup} />}
      {popup?.kind === "more" && <Menu x={popup.x} y={popup.y} label="Autres options" entries={moreMenu} onClose={closePopup} />}
      {popup?.kind === "limit" && <LimitPopover x={popup.x} y={popup.y} value={limit ?? 0} onClose={closePopup}
        onPick={(n) => void patch({ bandwidth_limit_kbps: n || null }).catch(fail)} />}
      {notice && <div className={notice.bad ? "notice bad" : "notice"} role={notice.bad ? "alert" : "status"}>
        <span>{notice.text}</span>
        {notice.undo && <button type="button" onClick={() => { notice.undo!(); setNotice(null); }}>Annuler</button>}
        <button type="button" aria-label="Fermer le message" onClick={() => setNotice(null)}><X size={14} /></button></div>}
      {modals()}
    </div>
  );
}

export default App;
