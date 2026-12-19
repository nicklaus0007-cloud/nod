import React from "react";
import type { TorrentFile } from "../types";

/** Qualités proposées pour une liste de vidéos (chaque vidéo a ses propres formats). */
export const QUALITIES: { id: string; label: string; ext: string; format: string }[] = [
  { id: "best", label: "MP4 • meilleure qualité", ext: "mp4", format: "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best" },
  ...[2160, 1440, 1080, 720, 480, 360].map((h) => ({
    id: String(h),
    label: `MP4 • ${h}p au maximum`,
    ext: "mp4",
    format: `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
  })),
  { id: "mkv", label: "MKV • meilleure qualité", ext: "mkv", format: "bestvideo+bestaudio/best" },
  { id: "mp3", label: "MP3 • audio seul", ext: "mp3", format: "bestaudio/best" },
  { id: "m4a", label: "M4A • audio seul", ext: "m4a", format: "bestaudio[ext=m4a]/bestaudio/best" },
  { id: "opus", label: "Opus • audio seul", ext: "opus", format: "bestaudio[acodec^=opus]/bestaudio/best" },
  { id: "flac", label: "FLAC • audio seul", ext: "flac", format: "bestaudio/best" },
];

export interface Extras {
  download_subtitles: boolean;
  embed_chapters: boolean;
  sponsorblock?: string;
}

export const NO_EXTRAS: Extras = { download_subtitles: false, embed_chapters: false };

/** Sous-titres, chapitres et passages sponsorisés d'une vidéo. */
export const ExtrasPicker: React.FC<{
  value: Extras;
  onChange: (value: Extras) => void;
  audio?: boolean;
  disabled?: boolean;
}> = ({ value, onChange, audio, disabled }) => (
  <div className="extras">
    {!audio && (
      <label>
        <input type="checkbox" disabled={disabled} checked={value.download_subtitles}
          onChange={(e) => onChange({ ...value, download_subtitles: e.target.checked })} />
        Sous-titres
      </label>
    )}
    <label>
      <input type="checkbox" disabled={disabled} checked={value.embed_chapters}
        onChange={(e) => onChange({ ...value, embed_chapters: e.target.checked })} />
      Chapitres
    </label>
    <label title="Passages signalés par la communauté SponsorBlock, sur YouTube">
      Sponsors
      <select className="input" disabled={disabled} value={value.sponsorblock ?? ""}
        onChange={(e) => onChange({ ...value, sponsorblock: e.target.value || undefined })}>
        <option value="">garder</option>
        <option value="mark">marquer en chapitres</option>
        <option value="remove">couper</option>
      </select>
    </label>
  </div>
);

export function formatSize(bytes: number): string {
  const units = ["o", "Ko", "Mo", "Go", "To"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Choix des fichiers d'un torrent. */
export const TorrentFiles: React.FC<{
  files: TorrentFile[];
  selected: Set<number>;
  onChange: (selected: Set<number>) => void;
}> = ({ files, selected, onChange }) => {
  const size = files.reduce((sum, f) => sum + (selected.has(f.index) ? f.size : 0), 0);
  const toggle = (index: number) => {
    const next = new Set(selected);
    if (!next.delete(index)) next.add(index);
    onChange(next);
  };
  return (
    <div className="torrent-files">
      <label className="torrent-all">
        <input type="checkbox" checked={selected.size === files.length}
          onChange={(e) => onChange(new Set(e.target.checked ? files.map((f) => f.index) : []))} />
        {selected.size} fichier(s) sur {files.length} · {formatSize(size)}
      </label>
      <div className="pick-list">
        {files.map((f) => (
          <label key={f.index} title={f.path}>
            <input type="checkbox" checked={selected.has(f.index)} onChange={() => toggle(f.index)} />
            <span>{f.path}</span>
            <small>{formatSize(f.size)}</small>
          </label>
        ))}
      </div>
    </div>
  );
};
