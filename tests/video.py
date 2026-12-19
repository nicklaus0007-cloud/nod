"""Teste uniquement la copie temporaire de l'exécutable Windows livré."""
import hashlib
import os
import secrets
import urllib.error

TOKEN = secrets.token_hex(32)
import http.server
import json
import pathlib
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import sys
import urllib.request

def api(path, **body):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body else None,
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    with urllib.request.urlopen(req, timeout=90) as res:
        return json.load(res)


def wait_end(key):
    for _ in range(240):
        task = next(t for t in api("downloads") if t["id"] == key)
        if task["stage"] in ("failed", "completed"):
            print(task["filename"], task["stage"], task["needs_refresh"], flush=True)
            return task
        time.sleep(0.5)
    raise TimeoutError()


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    root = pathlib.Path(tmp)
    exe = root / "NOD-Test.exe"
    shutil.copyfile(sys.argv[1], exe)
    # Compilation locale (MinGW) : la bibliothèque WebView2 est à côté du programme.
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
    cfg = dict(download_dir=str(root), temp_dir=str(store / "parts"), default_segments=8,
               max_concurrent_downloads=2, bridge_port=port, overlay_position="top-right",
               overlay_remember_position=True, intercept_extensions=[])
    (store / "config.json").write_text(json.dumps(cfg))
    app = subprocess.Popen([exe], cwd=root, env=dict(os.environ, NOD_CONTROL_TOKEN=TOKEN))
    try:
        for _ in range(45):
            try:
                if api("config")["download_dir"] == str(root):
                    break
            except OSError:
                time.sleep(1)
        else:
            raise TimeoutError("Démarrage du pont local")
        from functools import partial
        gate = threading.Event()
        requested = []
        class Media(http.server.SimpleHTTPRequestHandler):
            def do_GET(self):
                if self.path.startswith("/mpegts") and self.path.endswith(".ts"):
                    requested.append(self.path)
                    if self.path in {f"/mpegts{i}.ts" for i in range(4,8)}:
                        gate.wait(40)
                try:
                    super().do_GET()
                except ConnectionError:
                    pass

            def log_message(self, *args):
                pass
        media = root / "input"
        media.mkdir()
        video = http.server.ThreadingHTTPServer(("127.0.0.1", 0), partial(Media, directory=str(media)))
        threading.Thread(target=video.serve_forever, daemon=True).start()
        for kind in ("mpegts", "fmp4"):
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
                "-f", "lavfi", "-i", "sine=frequency=440", "-t", "8", "-c:v", "libx264",
                "-preset", "ultrafast", "-g", "24", "-c:a", "aac", "-hls_time", "1",
                "-hls_list_size", "0", "-hls_segment_type", kind, kind + ".m3u8"], cwd=media, check=True)
            link = f"http://127.0.0.1:{video.server_port}/{kind}.m3u8"
            for ext in ("mkv", "ts", "mp4"):
                fmt = "best" if ext == "ts" else "bestvideo+bestaudio/best"
                task = api("downloads", url=link, filename=kind+"."+ext, target_container=ext, format_id=fmt)
                if kind == "mpegts" and ext == "mkv":
                    key = task["id"]
                    # Wait for the native HLS downloader to commit at least one fragment.
                    for _ in range(250):
                        try:
                            if any(json.loads(p.read_bytes())["downloader"]["current_fragment"]["index"] >= 2
                                   for p in root.rglob("*.ytdl")):
                                break
                        except (OSError, KeyError, ValueError):
                            pass
                        time.sleep(0.1)
                    else:
                        raise AssertionError(("No HLS checkpoint", requested, api("downloads")[0].get("error")))
                    req = urllib.request.Request(base + f"downloads/{key}/pause", b"",
                                                 {"Authorization":"Bearer "+TOKEN})
                    with urllib.request.urlopen(req,timeout=10) as res:
                        assert res.status == 204
                    time.sleep(0.8)
                    assert not pathlib.Path(task["output_path"]).exists()
                    assert next(t for t in api("downloads") if t["id"] == key)["stage"] == "paused"
                    requested.clear()
                    gate.set()
                    api(f"downloads/{key}/resume", restart=True)
                done = wait_end(task["id"])
                if kind == "mpegts" and ext == "mkv":
                    assert "/mpegts0.ts" not in requested and "/mpegts1.ts" not in requested, requested
                    assert any(f"/mpegts{i}.ts" in requested for i in range(4,8)), requested
                    print("HLS resume OK", requested, flush=True)
                assert done["stage"] == "completed", done["error"]
                result = pathlib.Path(done["output_path"])
                info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
                    "format=format_name,duration:stream=codec_type", "-of", "json", result]))
                print(info["format"], flush=True)
                assert {"mkv":"matroska","ts":"mpegts","mp4":"mp4"}[ext] in info["format"]["format_name"]
                assert abs(float(info["format"]["duration"]) - 8) < 0.3
                assert {"video", "audio"} <= {s["codec_type"] for s in info["streams"]}
                assert hashlib.sha256(result.read_bytes()).hexdigest() == done["sha256"]
                subprocess.run(["ffmpeg","-v","error","-xerror","-i",result,"-f","null","-"],check=True)
        # Run mixed HTTP and yt-dlp transfers against a single shared target.
        cfg["bandwidth_limit_kbps"] = 512
        req = urllib.request.Request(base+"config",json.dumps(cfg).encode(),
            {"Content-Type":"application/json","Authorization":"Bearer "+TOKEN},method="PUT")
        with urllib.request.urlopen(req,timeout=30) as res:
            assert res.status == 200
        fixture = os.urandom(2 * 1024 * 1024)
        (media/"sample.bin").write_bytes(fixture)
        local = f"http://127.0.0.1:{video.server_port}/"
        limited = api("downloads", url=local+"fmp4.m3u8", filename="limited.mp4",
                      target_container="mp4", format_id="bestvideo+bestaudio/best")
        for _ in range(200):
            state = next(t for t in api("downloads") if t["id"]==limited["id"])
            if state["stage"]=="processing_stream": break
            time.sleep(0.05)
        assert state["stage"]=="processing_stream"
        started = time.monotonic()
        direct = api("downloads",url=local+"sample.bin",filename="sample.bin")
        result = wait_end(direct["id"])
        elapsed = time.monotonic()-started
        assert elapsed >= 3.8, elapsed
        assert result["stage"]=="completed" and pathlib.Path(result["output_path"]).read_bytes()==fixture
        streamed = wait_end(limited["id"])
        assert streamed["stage"]=="completed", streamed["error"]
        subprocess.run(["ffmpeg","-v","error","-xerror","-i",streamed["output_path"],"-f","null","-"],check=True)
        print("Mixed HTTP + video OK, 2 MiB HTTP in", round(elapsed,2), "s at 512 KiB/s total target", flush=True)
        video.shutdown()
        print("6 fichiers vérifiés et décodés", flush=True)
    finally:
        app.terminate()
        app.wait()
