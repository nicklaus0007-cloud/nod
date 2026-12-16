"""Essai reproductible des commandes multimédias, sans site distant."""
import json
import subprocess
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.endswith((".ts", ".m4s")):
            time.sleep(0.08)
        super().do_GET()


def run(*args):
    return subprocess.check_output(args, cwd=folder, text=True)


with tempfile.TemporaryDirectory() as folder:
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=folder))
    server.request_queue_size = 64
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for kind in ("mpegts", "fmp4"):
        run("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=440", "-t", "24", "-c:v", "libx264",
            "-preset", "ultrafast", "-g", "24", "-c:a", "aac", "-hls_time", "1",
            "-hls_list_size", "0", "-hls_segment_type", kind, kind + ".m3u8")
        url = f"http://127.0.0.1:{server.server_port}/{kind}.m3u8"
        for ext, fixed, n in [("mkv", False, 16), ("ts", False, 16),
                              ("mkv", True, 1), ("mkv", True, 16), ("ts", True, 16)]:
            out = f"{kind}-{fixed}-{n}.{ext}"
            fmt = "best" if ext == "ts" else "bestvideo+bestaudio/best"
            args = ["--merge-output-format", "mkv"] if ext == "mkv" else ["--hls-use-mpegts"]
            if fixed and ext == "mkv":
                args += ["--remux-video", "mkv"]
            dest = out if not fixed else out + (".source" if ext == "ts" else ".%(ext)s")
            start = time.monotonic()
            run("yt-dlp", "--ignore-config", "--no-playlist", "--concurrent-fragments",
                str(n), "-f", fmt, "-o", dest, *args, url)
            if fixed and ext == "ts":
                run("ffmpeg", "-v", "error", "-n", "-i", dest, "-map", "0:v",
                    "-map", "0:a?", "-c", "copy", "-f", "mpegts", out)
            elif fixed:
                out += ".mkv"
            elapsed = time.monotonic() - start
            data = json.loads(run("ffprobe", "-v", "error", "-show_entries",
                                  "format=format_name,duration:stream=codec_type", "-of", "json", out))
            print(out, data["format"], round(elapsed, 2), flush=True)
            if fixed:
                assert ("matroska" if ext == "mkv" else "mpegts") in data["format"]["format_name"]
                assert abs(float(data["format"]["duration"]) - 24) < 0.3
                assert {"video", "audio"} <= {s["codec_type"] for s in data["streams"]}
    server.shutdown()
