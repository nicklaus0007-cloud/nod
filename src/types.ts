export type ContentType = "standard_file" | "streaming_video" | "torrent";

export type DownloadStage =
  | "initializing"
  | "intercepted"
  | "queued"
  | "scheduled"
  | "detecting_content"
  | "downloading_file"
  | "processing_stream"
  | "assembling_and_muxing"
  | "post_processing"
  | "completed"
  | "paused"
  | "failed"
  | "canceled";

export type FileCategory =
  | "all"
  | "videos"
  | "music"
  | "programs"
  | "documents"
  | "compressed"
  | "other";

export interface FormatOption {
  format_id: string;
  ext: string;
  resolution?: string | null;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
  filesize_approx?: number | null;
  has_video: boolean;
  has_audio: boolean;
  label: string;
}

export interface TorrentFile {
  index: number;
  path: string;
  size: number;
}

export interface LinkItem {
  url: string;
  title: string;
  kind: string;
  duration_seconds?: number | null;
  thumbnail?: string | null;
}

/** Liste envoyée par l'extension du navigateur. */
export interface PendingBatch {
  kind: "playlist" | "links";
  url: string;
  title?: string | null;
  items: LinkItem[];
  user_agent?: string | null;
  cookies?: string | null;
}

export interface Collection {
  title: string;
  items: LinkItem[];
  truncated: boolean;
}

export interface GrabState {
  title: string;
  visited: number;
  waiting: number;
  done: boolean;
  error?: string | null;
  items: LinkItem[];
}

export type AfterAll = "nothing" | "sleep" | "shutdown" | "quit";
export interface AfterAllState { action: AfterAll; remaining?: number | null }

export interface Snapshot {
  /** Corbeille comprise : voir `trashed_at`. */
  tasks: DownloadTask[];
  after_all: AfterAllState;
  bridge: string;
  /** Dernier signe de l'extension, en secondes Unix (0 : aucun). */
  browser_seen: number;
  free_bytes?: number | null;
  held: boolean;
}

export interface ToolUpdate { messages: string[]; changed: boolean; failed: boolean }
export interface AppRelease { version: string; sha256: string; signature: string; notes: string }

export interface ProbeResult {
  url: string;
  filename: string;
  content_type: ContentType;
  mime_type?: string | null;
  total_bytes?: number | null;
  supports_ranges: boolean;
  title?: string | null;
  thumbnail?: string | null;
  duration_seconds?: number | null;
  formats: FormatOption[];
  files?: TorrentFile[];
}

export interface SegmentProgress {
  index: number;
  start: number;
  end: number;
  downloaded: number;
  status: string;
}

export interface WeeklyWindow { name: string; days: number; start: number; end: number }

export interface DownloadTask {
  window?: WeeklyWindow | null;
  priority?: boolean;
  id: string;
  url: string;
  filename: string;
  output_path: string;
  content_type: ContentType;
  category: FileCategory;
  stage: DownloadStage;
  total_bytes?: number | null;
  downloaded_bytes: number;
  speed_bps: number;
  eta_seconds?: number | null;
  segments: number;
  supports_ranges: boolean;
  segment_progress: SegmentProgress[];
  selected_format?: string | null;
  target_container?: string | null;
  scheduled_at?: string | null;
  sha256?: string | null;
  referrer?: string | null;
  user_agent?: string | null;
  cookies?: string | null;
  download_subtitles?: boolean;
  error?: string | null;
  /** Lien expiré : un nouveau lien est attendu depuis la page d'origine. */
  needs_refresh?: boolean;
  page_url?: string | null;
  embed_chapters?: boolean;
  sponsorblock?: string | null;
  torrent_files?: number[] | null;
  thumbnail?: string | null;
  duration_seconds?: number | null;
  quality?: string | null;
  /** Temps de transfert, pauses exclues. */
  active_ms?: number;
  trashed_at?: string | null;
  group?: string | null;
  category_key?: string | null;
  created_at: string;
  updated_at: string;
}

export interface StartDownloadRequest {
  window?: WeeklyWindow | null;
  priority?: boolean;
  url: string;
  filename?: string;
  output_dir?: string;
  segments?: number;
  format_id?: string;
  target_container?: string;
  referrer?: string;
  user_agent?: string;
  cookies?: string;
  page_url?: string;
  download_subtitles?: boolean;
  scheduled_at?: string | null;
  start_paused?: boolean;
  embed_chapters?: boolean;
  sponsorblock?: string;
  torrent_files?: number[];
  /** Ajout immédiat : l'adresse est analysée au démarrage du téléchargement. */
  deferred?: boolean;
  content_type?: ContentType;
  group?: string;
  category_key?: string;
  thumbnail?: string;
  duration_seconds?: number;
  quality?: string;
}

export interface CustomCategory { name: string; extensions: string[] }

export interface OpenDmConfig {
  download_dir: string;
  temp_dir: string;
  default_segments: number;
  max_concurrent_downloads: number;
  bandwidth_limit_kbps?: number | null;
  bridge_port: number;
  overlay_position: "top-right" | "top-left" | "bottom-right" | "bottom-left";
  overlay_remember_position: boolean;
  intercept_extensions: string[];
  yt_dlp_path?: string | null;
  ffmpeg_path?: string | null;
  category_dirs?: Record<string, string>;
  notify: boolean;
  auto_update_tools: boolean;
  subtitle_langs: string;
  intercept_min_kb: number;
  torrent_upload_kbps: number;
  show_complete: boolean;
  queues: WeeklyWindow[];
  custom_categories: CustomCategory[];
  queue_held: boolean;
}

export interface ToolStatus {
  yt_dlp_available: boolean;
  yt_dlp_version?: string | null;
  yt_dlp_resolved_path?: string | null;
  ffmpeg_available: boolean;
  ffmpeg_version?: string | null;
  ffmpeg_resolved_path?: string | null;
}

export interface PendingIntercept {
  id: string;
  url: string;
  filename?: string | null;
  format_id?: string | null;
  target_container?: string | null;
  referrer?: string | null;
  user_agent?: string | null;
  cookies?: string | null;
  page_url?: string | null;
  probe: ProbeResult;
  created_at: string;
  download_subtitles?: boolean;
  embed_chapters?: boolean;
  sponsorblock?: string | null;
}
