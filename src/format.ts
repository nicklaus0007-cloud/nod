import type { DownloadStage, DownloadTask, OpenDmConfig, WeeklyWindow } from "./types";

const number = (value: number, digits: number) =>
  value.toLocaleString("fr-FR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });

export function bytes(value?: number | null): string {
  if (value == null) return "—";
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let n = value;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${number(n, i === 0 || n >= 100 ? 0 : 1)} ${units[i]}`;
}

export const rate = (bps: number) => `${bytes(bps)}/s`;

/** Durée d'attente : « 1 h 04 min », « 2 min 05 s » ou « 12 s ». */
export function span(seconds?: number | null): string {
  if (seconds == null) return "—";
  const s = Math.max(0, Math.round(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (s >= 86400) return `${Math.floor(s / 86400)} j ${Math.floor((s % 86400) / 3600)} h`;
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${pad(Math.floor((s % 3600) / 60))} min`;
  return s >= 60 ? `${Math.floor(s / 60)} min ${pad(s % 60)} s` : `${s} s`;
}

/** Durée d'un média : « 9:56 » ou « 1:02:03 ». */
export function clip(seconds?: number | null): string {
  if (!seconds) return "";
  const s = Math.round(seconds);
  const parts = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  return (parts[0] ? parts : parts.slice(1)).map((n, i) => (i ? String(n).padStart(2, "0") : n)).join(":");
}

export function when(iso: string): string {
  const date = new Date(iso);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const time = date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((day(new Date()) - day(date)) / 86400000);
  if (days === 0) return `Aujourd’hui ${time}`;
  if (days === 1) return `Hier ${time}`;
  return date.toLocaleDateString("fr-FR", { day: "numeric", month: "short",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}

export function hostOf(url: string): string {
  if (url.startsWith("magnet:")) return "BitTorrent";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export type Status = "active" | "waiting" | "completed" | "failed";

export function statusOf(stage: DownloadStage): Status {
  if (stage === "completed") return "completed";
  if (stage === "failed" || stage === "canceled") return "failed";
  return ["queued", "scheduled", "paused", "intercepted"].includes(stage) ? "waiting" : "active";
}

export const STAGES: Record<DownloadStage, string> = {
  initializing: "Préparation",
  intercepted: "Capturé",
  queued: "En file",
  scheduled: "Planifié",
  detecting_content: "Analyse",
  downloading_file: "Téléchargement",
  processing_stream: "Téléchargement",
  assembling_and_muxing: "Assemblage",
  post_processing: "Vérification",
  completed: "Terminé",
  paused: "En pause",
  failed: "Échec",
  canceled: "Annulé",
};

/** Avancement de 0 à 100, ou `null` si la taille est inconnue. */
export function percent(t: DownloadTask): number | null {
  if (t.stage === "completed") return 100;
  if (!t.total_bytes) return null;
  return Math.min(100, (t.downloaded_bytes / t.total_bytes) * 100);
}

export const percentText = (value: number) =>
  `${value >= 100 ? 100 : value.toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`;

export const canPause = (t: DownloadTask) =>
  ["initializing", "detecting_content", "queued", "scheduled", "downloading_file", "processing_stream"].includes(t.stage);
export const canResume = (t: DownloadTask) => t.stage === "paused" || t.stage === "failed";

export const clock = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
export const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

const DAYS = ["lun", "mar", "mer", "jeu", "ven", "sam", "dim"];
export const daysText = (days: number) =>
  days === 127 ? "tous les jours" : DAYS.filter((_, i) => days & (1 << i)).join(", ");
export const queueText = (w: WeeklyWindow) => `${clock(w.start)}–${clock(w.end)}, ${daysText(w.days)}`;

/** Clé d'une catégorie ajoutée par l'utilisateur. */
export const customKey = (name: string) => `custom:${name}`;

export function categoryOf(t: DownloadTask, config: OpenDmConfig | null): string {
  const custom = config?.custom_categories ?? [];
  const chosen = t.category_key;
  if (chosen && (!chosen.startsWith("custom:") || custom.some((c) => customKey(c.name) === chosen))) return chosen;
  const ext = extOf(t.filename);
  const found = custom.find((c) => c.extensions.includes(ext));
  return found ? customKey(found.name) : t.category;
}

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export const CATEGORIES: Record<string, string> = {
  videos: "Vidéos",
  music: "Musique",
  documents: "Documents",
  programs: "Programmes",
  compressed: "Archives",
  other: "Autres",
};
export const categoryName = (key: string) => CATEGORIES[key] ?? key.replace(/^custom:/, "");
