import { invoke } from "@tauri-apps/api/core";
import type {
  AfterAll,
  AfterAllState,
  AppRelease,
  Collection,
  GrabState,
  PendingBatch,
  ToolUpdate,
  DownloadTask,
  OpenDmConfig,
  ProbeResult,
  Snapshot,
  StartDownloadRequest,
  ToolStatus,
  WeeklyWindow,
} from "./types";

const BRIDGE_BASE = "http://127.0.0.1:45678/api";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function httpJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BRIDGE_BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return res.json() as Promise<T>;
}

export const api = {
  async bridgeStatus(): Promise<string> { return invoke("bridge_status"); },
  async showMonitor(): Promise<void> { return invoke("show_monitor"); },

  /** État complet de la fenêtre principale. */
  async snapshot(): Promise<Snapshot> {
    if (isTauri()) return invoke("snapshot");
    return { tasks: await httpJson<DownloadTask[]>("/downloads"), after_all: { action: "nothing" },
      bridge: "", browser_seen: 0, free_bytes: null, held: false };
  },
  /** Change seulement les réglages indiqués. */
  async patchConfig(patch: Partial<OpenDmConfig>): Promise<OpenDmConfig> {
    if (isTauri()) return invoke("patch_config", { patch });
    const config = { ...(await this.getConfig()), ...patch };
    await this.updateConfig(config);
    return config;
  },
  async trashDownload(id: string, withFile = false): Promise<void> {
    if (isTauri()) return invoke("trash_download", { id, withFile });
    return httpJson(`/downloads/${id}`, { method: "DELETE" });
  },
  async restoreDownload(id: string): Promise<void> { return invoke("restore_download", { id }); },
  async setTaskQueue(id: string, window: WeeklyWindow | null): Promise<void> { return invoke("set_task_queue", { id, window }); },
  async setTaskPriority(id: string, priority: boolean): Promise<void> { return invoke("set_task_priority", { id, priority }); },
  async setTaskCategory(id: string, key: string | null): Promise<void> { return invoke("set_task_category", { id, key }); },
  async thumbnail(id: string): Promise<string | null> { return invoke("thumbnail", { id }); },
  async openSourcePage(id: string): Promise<void> { return invoke("open_source_page", { id }); },
  /** Cette fenêtre annonce elle-même la fin de ce téléchargement. */
  async followTask(id: string | null): Promise<void> {
    if (isTauri()) return invoke("follow_task", { id });
  },
  async finishedTasks(): Promise<DownloadTask[]> { return invoke("finished_tasks"); },
  async showSelf(): Promise<void> { return invoke("show_self"); },
  async dragSelf(): Promise<void> { return invoke("drag_self"); },

  async getToolStatus(): Promise<ToolStatus> {
    if (isTauri()) return invoke("get_tool_status");
    return httpJson("/tools");
  },

  async getConfig(): Promise<OpenDmConfig> {
    if (isTauri()) return invoke("get_config");
    return httpJson("/config");
  },

  async updateConfig(config: OpenDmConfig): Promise<ToolStatus> {
    if (isTauri()) return invoke("update_config", { config });
    return httpJson("/config", {
      method: "PUT",
      body: JSON.stringify(config),
    });
  },

  async probeUrl(url: string): Promise<ProbeResult> {
    if (isTauri()) return invoke("probe_url", { url });
    return httpJson("/probe", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
  },

  async listDownloads(): Promise<DownloadTask[]> {
    if (isTauri()) return invoke("list_downloads");
    return httpJson("/downloads");
  },

  async startDownload(request: StartDownloadRequest): Promise<DownloadTask> {
    if (isTauri()) return invoke("start_download", { request });
    return httpJson("/downloads", {
      method: "POST",
      body: JSON.stringify(request),
    });
  },

  async pauseDownload(id: string): Promise<void> {
    if (isTauri()) return invoke("pause_download", { id });
    return httpJson(`/downloads/${id}/pause`, { method: "POST" });
  },

  /** Lien expiré : nouvel essai direct (« retry ») ou page d'origine ouverte (« opened »). */
  async refreshLink(id: string): Promise<string> {
    if (isTauri()) return invoke("refresh_link", { id });
    return "unsupported";
  },

  async resumeDownload(id: string): Promise<DownloadTask> {
    if (isTauri()) return invoke("resume_download", { id });
    return httpJson(`/downloads/${id}/resume`, { method: "POST" });
  },

  /** Suppression définitive, avec les données incomplètes. */
  async removeDownload(id: string): Promise<void> {
    if (isTauri()) return invoke("remove_download", { id });
    return httpJson(`/downloads/${id}`, { method: "DELETE" });
  },

  async takePendingIntercept(): Promise<import("./types").PendingIntercept | null> {
    if (isTauri()) return invoke("take_pending_intercept");
    return httpJson("/intercept/pending");
  },

  // ---- Fenêtre « Info sur le fichier » (application de bureau uniquement) ----
  async getIntercept(id: string): Promise<import("./types").PendingIntercept | null> {
    return invoke("get_intercept", { id });
  },
  async forgetIntercept(id: string): Promise<void> {
    return invoke("forget_intercept", { id });
  },
  async pickFolder(start?: string): Promise<string | null> {
    return invoke("pick_folder", { start: start ?? null });
  },
  async openPath(path: string): Promise<void> {
    return invoke("open_path", { path });
  },
  async revealPath(path: string): Promise<void> {
    return invoke("reveal_path", { path });
  },
  async resizeSelf(width: number, height: number): Promise<void> {
    return invoke("resize_self", { width, height });
  },
  async closeSelf(): Promise<void> {
    return invoke("close_self");
  },
  // ---- Windows : démarrage automatique, fin des téléchargements, mises à jour ----
  async getAutostart(): Promise<boolean> { return invoke("get_autostart"); },
  async setAutostart(enabled: boolean): Promise<void> { return invoke("set_autostart", { enabled }); },
  async getAfterAll(): Promise<AfterAllState> { return invoke("get_after_all"); },
  async setAfterAll(action: AfterAll): Promise<void> { return invoke("set_after_all", { action }); },
  async updateTools(): Promise<ToolUpdate> { return invoke("update_tools"); },
  async checkAppUpdate(): Promise<AppRelease | null> { return invoke("check_app_update"); },
  async installAppUpdate(release: AppRelease): Promise<void> {
    return invoke("install_app_update", { release });
  },

  // ---- Listes : playlists, pages, sites, torrents ----
  async collectPlaylist(url: string): Promise<Collection> { return invoke("collect_playlist", { url }); },
  async startGrab(options: { url: string; depth: number; max_pages: number }): Promise<string> {
    return invoke("start_grab", { options });
  },
  async grabState(id: string): Promise<GrabState | null> { return invoke("grab_state", { id }); },
  async stopGrab(id: string): Promise<void> { return invoke("stop_grab", { id }); },
  async takeBatch(): Promise<PendingBatch | null> { return invoke("take_batch"); },
  async importTorrent(bytes: Uint8Array): Promise<void> {
    return invoke("import_torrent", { bytes: Array.from(bytes) });
  },

  async showMain(): Promise<void> {
    return invoke("show_main");
  },
};

export function isDesktopApp(): boolean {
  return isTauri();
}

/** Libellé de la fenêtre Tauri courante (« main », « fileinfo-<id> »…), sans appel IPC. */
export function currentWindowLabel(): string | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
  };
  return w.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? null;
}
