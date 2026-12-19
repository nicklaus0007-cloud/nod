import { useEffect, useRef, useState } from "react";
import {
  AppWindow, Archive, Disc3, File, FileText, Film, Image, Magnet, Music, Tag,
} from "lucide-react";
import { api, isDesktopApp } from "../api";
import { categoryOf, clip, extOf } from "../format";
import type { DownloadTask, OpenDmConfig } from "../types";

const IMAGES = ["jpg", "jpeg", "png", "webp", "gif", "bmp"];
/** Images déjà lues pendant cette session, par téléchargement. */
const cache = new Map<string, string>();

export function CategoryIcon({ id, size = 16 }: { id: string; size?: number }) {
  const icons: Record<string, typeof File> = {
    videos: Film, music: Music, documents: FileText, programs: AppWindow, compressed: Archive, other: File,
  };
  const Icon = id.startsWith("custom:") ? Tag : icons[id] ?? File;
  return <Icon size={size} />;
}

/** Image de la vidéo ou de la photo ; à défaut, icône du type de fichier. */
export function Thumb({ task, config, large }: { task: DownloadTask; config: OpenDmConfig | null; large?: boolean }) {
  const box = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  const [src, setSrc] = useState(cache.get(task.id) ?? null);
  const done = task.stage === "completed";
  const kind = categoryOf(task, config);
  const ext = extOf(task.filename);
  const possible = isDesktopApp() && task.content_type !== "torrent" &&
    (Boolean(task.thumbnail) || (done && (task.category === "videos" || IMAGES.includes(ext))));

  useEffect(() => {
    if (!possible || src || !box.current) return;
    const watch = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    });
    watch.observe(box.current);
    return () => watch.disconnect();
  }, [possible, src]);

  useEffect(() => {
    if (!possible || !seen || src) return;
    let timer = 0;
    let left = 4; // l'image arrive souvent quelques secondes après l'ajout
    const read = async () => {
      const url = await api.thumbnail(task.id).catch(() => null);
      if (left === 0) return;
      if (url) {
        cache.set(task.id, url);
        setSrc(url);
      } else if (--left > 0) timer = window.setTimeout(read, 2500);
    };
    void read();
    return () => { left = 0; clearTimeout(timer); };
  }, [possible, seen, src, task.id, done]);

  const size = large ? 30 : 17;
  return (
    <span ref={box} className={`thumb ${src ? "has-image" : `tint-${kind.startsWith("custom:") ? "custom" : kind}`} ${large ? "large" : ""}`}>
      {src ? <img src={src} alt="" draggable={false} onError={() => { cache.delete(task.id); setSrc(null); }} />
        : task.content_type === "torrent" ? <Magnet size={size} />
        : ext === "iso" || ext === "img" ? <Disc3 size={size} />
        : IMAGES.includes(ext) ? <Image size={size} />
        : <CategoryIcon id={kind} size={size} />}
      {src && task.duration_seconds ? <small>{clip(task.duration_seconds)}</small> : null}
    </span>
  );
}
