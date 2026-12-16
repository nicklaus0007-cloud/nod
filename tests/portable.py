"""Teste uniquement la copie temporaire de l'exécutable Windows livré."""
import hashlib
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

payload = bytes(range(256)) * 32768


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.reply(False)

    def do_GET(self):
        self.reply(True)

    def reply(self, body):
        data = {"/expired.mp4": b"error_wrong_ip", "/ok.txt": b"Bonjour"}.get(self.path, payload)
        ranges = self.path.startswith("/ranges")
        requested = self.headers.get("Range") if ranges and "ignore" not in self.path else None
        self.send_response(206 if requested else 200)
        if ranges:
            self.send_header("Accept-Ranges", "bytes")
        if requested:
            a, b = map(int, requested.split("=")[1].split("-"))
            if "wrong" in self.path:
                a = a + 1
            self.send_header("Content-Range", f"bytes {a}-{b}/{len(data)}")
            data = data[a:b+1]
        self.send_header("Content-Length", str(len(data)))
        if self.path == "/truncated.bin" and body:
            data = data[:4096]
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        if body:
            for pos in range(0, len(data), 65536):
                self.wfile.write(data[pos:pos+65536])
                if self.path == "/new.mp4":
                    time.sleep(0.025)
                elif ranges and "ignore" not in self.path:
                    time.sleep(0.02)


def api(path, **body):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body else None,
                                 {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as res:
        return json.load(res)


def wait_end(key):
    for _ in range(120):
        task = next(t for t in api("downloads") if t["id"] == key)
        if task["stage"] in ("failed", "completed"):
            print(task["filename"], task["stage"], task["needs_refresh"], flush=True)
            return task
        time.sleep(0.5)
    raise TimeoutError()


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    root = pathlib.Path(tmp)
    exe = root / "OpenDM-Test.exe"
    shutil.copyfile("opendm-app.exe", exe)
    (root / "portable.txt").touch()
    store = root / "opendm-data"
    store.mkdir()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}/api/"
    cfg = dict(download_dir=str(root), temp_dir=str(store / "parts"), default_segments=8,
               max_concurrent_downloads=2, bridge_port=port, overlay_position="top-right",
               overlay_remember_position=True, intercept_extensions=[])
    (store / "config.json").write_text(json.dumps(cfg))
    app = subprocess.Popen([exe], cwd=root)
    try:
        for _ in range(45):
            try:
                if api("config")["download_dir"] == str(root):
                    break
            except OSError:
                time.sleep(1)
        else:
            raise TimeoutError("Démarrage du pont local")
        if "--ranges" in sys.argv:
            for mode in ("1", "8", "ignore"):
                name = f"ranges-{mode}.bin"
                start = time.monotonic()
                key = api("downloads", url=url + name, filename=name, segments=1 if mode == "1" else 8)["id"]
                state = wait_end(key)
                dest = pathlib.Path(state["output_path"])
                print(mode, round(time.monotonic() - start, 2), dest.stat().st_size if dest.exists() else None,
                      dest.exists() and dest.read_bytes() == payload, flush=True)
                assert state["stage"] == "completed" and dest.read_bytes() == payload
                assert state["sha256"] == hashlib.sha256(payload).hexdigest()
            wrong = api("downloads", url=url+"ranges-wrong.bin", filename="ranges-wrong.bin", segments=8)
            failed = wait_end(wrong["id"])
            assert failed["stage"] == "failed"
            assert not pathlib.Path(failed["output_path"]).exists()
            short = api("downloads", url=url+"truncated.bin", filename="truncated.bin")
            failed = wait_end(short["id"])
            assert failed["stage"] == "failed"
            assert not pathlib.Path(failed["output_path"]).exists()
            pending = [api("downloads", url=url+"ok.txt", filename="same.txt", start_paused=True)
                       for _ in range(2)]
            assert pending[0]["output_path"] != pending[1]["output_path"]
            sys.exit(0)
        for name in ("ok.txt", "expired.mp4"):
            key = api("downloads", url=url + name, filename=name)["id"]
            state = wait_end(key)
            if name == "ok.txt":
                assert state["stage"] == "completed"
                assert pathlib.Path(state["output_path"]).read_bytes() == b"Bonjour"
        assert any(t["id"] == key for t in api("refresh/wanted"))
        api(f"downloads/{key}/refresh", url=url + "new.mp4")
        print("Reprise demandée", flush=True)
        end = wait_end(key)
        assert end["stage"] == "completed"
        assert hashlib.sha256(pathlib.Path(end["output_path"]).read_bytes()).digest() == hashlib.sha256(payload).digest()
        print("SHA-256 OK", flush=True)
    finally:
        app.terminate()
        app.wait()
        server.shutdown()
