import { invoke } from "@tauri-apps/api/core";
import type {
  DownloadTask,
  OpenDmConfig,
  ProbeResult,
  StartDownloadRequest,
  ToolStatus,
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

  async resumeDownload(id: string): Promise<DownloadTask> {
    if (isTauri()) return invoke("resume_download", { id });
    return httpJson(`/downloads/${id}/resume`, { method: "POST" });
  },

  async removeDownload(id: string): Promise<void> {
    if (isTauri()) return invoke("remove_download", { id });
    return httpJson(`/downloads/${id}`, { method: "DELETE" });
  },

  async takePendingIntercept(): Promise<import("./types").PendingIntercept | null> {
    if (isTauri()) return invoke("take_pending_intercept");
    return httpJson("/intercept/pending");
  },
};
