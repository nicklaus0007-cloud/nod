"""Vrai torrent libre (Sintel, CC BY) et options vidéo, avec une copie portable de NOD.
Usage : python tests/online.py <NOD.exe>   (internet, yt-dlp, ffmpeg et ffprobe nécessaires)"""
import json
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

TOKEN = secrets.token_hex(32)
MAGNET = ("magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel"
          "&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fexplodie.org%3A6969")
VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw"


def api(path, **body):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body else None,
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    with urllib.request.urlopen(req, timeout=200) as res:
        return json.load(res)


def wait_end(key):
    for _ in range(600):
        task = next(t for t in api("downloads") if t["id"] == key)
        if task["stage"] in ("failed", "completed"):
            assert task["stage"] == "completed", task["error_message"]
            return task
        time.sleep(0.5)
    raise TimeoutError(task)


def ffprobe(path):
    return json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_chapters", "-of", "json", path],
                                     check=True, capture_output=True).stdout)


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    root = pathlib.Path(tmp)
    exe = root / "NOD-Test.exe"
    shutil.copyfile(sys.argv[1], exe)
    loader = pathlib.Path(sys.argv[1]).with_name("WebView2Loader.dll")
    if loader.exists():
        shutil.copyfile(loader, root / loader.name)
    (root / "portable.txt").touch()
    store = root / "opendm-data"
    store.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}/api/"
    (store / "config.json").write_text(json.dumps(dict(
        download_dir=str(root), temp_dir=str(store / "parts"), default_segments=8, max_concurrent_downloads=4,
        bridge_port=port, overlay_position="top-right", overlay_remember_position=True, intercept_extensions=[],
        auto_update_tools=False, notify=False, subtitle_langs="en.*,de")))
    app = subprocess.Popen([exe, "--hidden"], cwd=root, env=dict(
        os.environ, NOD_CONTROL_TOKEN=TOKEN, WEBVIEW2_USER_DATA_FOLDER=str(root / "webview")))
    try:
        for _ in range(45):
            try:
                api("config")
                break
            except OSError:
                time.sleep(1)

        jobs = {}
        for ext, fmt in [("mp4", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best"),
                         ("m4a", "bestaudio[ext=m4a]/bestaudio/best"),
                         ("opus", "bestaudio[acodec^=opus]/bestaudio/best"), ("flac", "bestaudio/best")]:
            jobs[ext] = api("downloads", url=VIDEO, deferred=True, content_type="streaming_video",
                            filename="zoo." + ext, format_id=fmt, target_container=ext,
                            download_subtitles=ext == "mp4", embed_chapters=True, sponsorblock="mark")["id"]
        for ext, key in jobs.items():
            task = wait_end(key)
            info = ffprobe(task["output_path"])
            codecs = [s["codec_type"] + ":" + s["codec_name"] for s in info["streams"]]
            print("OK ", task["filename"], codecs, len(info["chapters"]), "chapitre(s)", flush=True)
            assert task["output_path"].endswith("zoo." + ext)
            if ext == "mp4":
                assert any(c.startswith("subtitle") for c in codecs)
            else:
                assert {"m4a": "aac"}.get(ext, ext) in codecs[0]
        assert not [p.name for p in root.glob("*") if p.suffix in (".vtt", ".srt", ".part", ".ytdl")]

        start = time.monotonic()
        probe = api("probe", url=MAGNET)
        print("OK  magnet :", probe["title"], len(probe["files"]), "fichiers,", round(time.monotonic() - start), "s", flush=True)
        assert "&tr=" not in probe["url"]
        wanted = [f for f in probe["files"] if f["path"].endswith((".srt", ".jpg"))]
        key = api("downloads", url=probe["url"], torrent_files=[f["index"] for f in wanted])["id"]
        task = wait_end(key)
        folder = pathlib.Path(task["output_path"])
        got = {p.relative_to(folder).as_posix(): p.stat().st_size for p in folder.rglob("*") if p.is_file()}
        assert got == {f["path"]: f["size"] for f in wanted}, got
        assert not list(root.glob(".nod-*"))
        print("OK  torrent réel,", len(got), "fichiers choisis,", sum(got.values()), "octets", flush=True)

        # Torrent supprimé en plein transfert : aucun reste sur le disque.
        key = api("downloads", url=MAGNET, filename="Entier")["id"]
        for _ in range(240):
            if next(t for t in api("downloads") if t["id"] == key)["downloaded_bytes"] > 1_000_000:
                break
            time.sleep(0.5)
        request = urllib.request.Request(base + "downloads/" + key, method="DELETE",
                                         headers={"Authorization": "Bearer " + TOKEN})
        urllib.request.urlopen(request, timeout=20).close()
        for _ in range(40):
            if not list(root.glob(".nod-*")):
                break
            time.sleep(0.5)
        assert not list(root.glob(".nod-*")) and not (root / "Entier").exists()
        print("OK  suppression en cours de transfert sans reste", flush=True)
    finally:
        app.terminate()
        app.wait(timeout=15)
