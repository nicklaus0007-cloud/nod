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

payload = hashlib.shake_256(b"NOD synthetic fixture").digest(8 * 1024 * 1024)
hits = {}
gate = threading.Event()
sent_after_restart = []
version = 1
lock = threading.Lock()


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
        if requested and "adaptive" in self.path:
            with lock:
                hits[requested] = hits.get(requested, 0) + 1
                first = hits[requested] == 1
            if first and requested.startswith("bytes=0-"):
                self.send_response(429)
                self.send_header("Retry-After", "1")
                self.end_headers()
                return
        crash = self.path.startswith("/ranges-crash")
        if crash and version == 2:
            data = payload[::-1]
        self.send_response(206 if requested else 200)
        if self.path == "/ranges-stale.bin":
            self.send_header("ETag", '"new"' if body else '"old"')
            if requested:
                data = payload[::-1]
        if crash:
            self.send_header("ETag", f'"v{version}"')
        if ranges:
            self.send_header("Accept-Ranges", "bytes")
        if requested:
            a, b = map(int, requested.split("=")[1].split("-"))
            if crash and gate.is_set():
                sent_after_restart.append((a, b, self.headers.get("If-Range")))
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
                if crash and pos == 786432:
                    gate.wait(60)
                try:
                    self.wfile.write(data[pos:pos+65536])
                except ConnectionError:
                    return  # expected when the engine rejects malformed range responses
                if self.path == "/new.mp4":
                    time.sleep(0.025)
                elif ranges and "ignore" not in self.path:
                    time.sleep(0.02)


def api(path, **body):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body else None,
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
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
    exe = root / "NOD-Test.exe"
    shutil.copyfile("NOD.exe", exe)
    # Compilation locale (MinGW) : la bibliothèque WebView2 est à côté du programme.
    loader = pathlib.Path("NOD.exe").with_name("WebView2Loader.dll")
    if loader.exists():
        shutil.copyfile(loader, root / loader.name)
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
    blocker = None
    if "--port" in sys.argv:
        blocker = socket.socket()
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        blocker.bind(("127.0.0.1", port))
        blocker.listen()
    app = subprocess.Popen([exe], cwd=root, env=dict(os.environ, NOD_CONTROL_TOKEN=TOKEN))
    try:
        if blocker:
            time.sleep(6)
            assert app.poll() is None
            blocker.close()
        for _ in range(45):
            try:
                if api("config")["download_dir"] == str(root):
                    break
            except OSError:
                time.sleep(1)
        else:
            raise TimeoutError("Démarrage du pont local")
        if "--port" in sys.argv:
            assert api("health")["status"] == "ok"
            print("Bridge recovered after port collision", flush=True)
            sys.exit(0)
        if "--queue" in sys.argv:
            from datetime import datetime, timedelta, timezone
            def resize(limit):
                cfg["max_concurrent_downloads"] = limit
                request = urllib.request.Request(base+"config",json.dumps(cfg).encode(),
                    {"Content-Type":"application/json","Authorization":"Bearer "+TOKEN},method="PUT")
                with urllib.request.urlopen(request,timeout=10) as res:
                    assert res.status == 200
            def submit(name,**kwargs):
                return api("downloads",url=url+name,filename=name,segments=1,**kwargs)["id"]
            def stage(key):
                return next(t for t in api("downloads") if t["id"] == key)["stage"]
            first = submit("ranges-crash-block1.bin")
            second = submit("ranges-crash-block2.bin")
            for _ in range(100):
                if all(stage(k)=="downloading_file" for k in (first,second)): break
                time.sleep(0.05)
            assert all(stage(k)=="downloading_file" for k in (first,second))
            resize(1)
            normal = submit("ranges-crash-normal.bin")
            urgent = submit("ranges-crash-high.bin",priority=True)
            time.sleep(0.4)
            assert stage(normal) == stage(urgent) == "queued"
            resize(3)
            for _ in range(60):
                if stage(urgent)=="downloading_file": break
                time.sleep(0.1)
            assert stage(normal)=="queued" and stage(urgent)=="downloading_file"
            gate.set()
            for k in (first,second,normal,urgent):
                assert wait_end(k)["stage"]=="completed"
            scheduled = submit("ok.txt",scheduled_at=(datetime.now(timezone.utc)+timedelta(seconds=3)).isoformat())
            assert stage(scheduled)=="scheduled"
            assert wait_end(scheduled)["stage"]=="completed"
            now = datetime.now()
            minute = now.hour * 60 + now.minute
            closed = dict(name="Nuit", days=127, start=(minute+60)%1440, end=(minute+120)%1440)
            opened = dict(name="Jour", days=127, start=(minute-60)%1440, end=(minute+60)%1440)
            waiting = submit("waiting.txt", window=closed)
            active = submit("active.txt", window=opened)
            assert wait_end(active)["stage"]=="completed"
            assert stage(waiting)=="scheduled"
            request = urllib.request.Request(base+f"downloads/{waiting}/pause", data=b"{}",
                headers={"Authorization":"Bearer "+TOKEN},method="POST")
            with urllib.request.urlopen(request,timeout=10) as res:
                assert res.status == 204
            assert stage(waiting)=="paused"
            api(f"downloads/{waiting}/resume", restart=True)
            assert stage(waiting)=="scheduled"
            assert next(t for t in api("downloads") if t["id"]==waiting)["window"]==closed
            print("Queue resize, priority, one-time and weekly schedules OK",flush=True)
            sys.exit(0)
        if "--crash" in sys.argv:
            for scenario in ("stable", "corrupt", "changed"):
                change = scenario == "changed"
                gate.clear()
                sent_after_restart.clear()
                name = f"ranges-crash-{scenario}.bin"
                task = api("downloads", url=url+name, filename=name, segments=2)
                key = task["id"]
                dest = pathlib.Path(task["output_path"])
                parts = store / "parts"
                shared = parts / (key + ".ranges")
                checkpoints = parts / (key + ".map")
                def counts():
                    raw = checkpoints.read_bytes() if checkpoints.exists() else b""
                    return [int.from_bytes(raw[i:i+8], "little") for i in range(0, len(raw), 40)]
                for _ in range(250):
                    if sum(counts()) >= 1048576:
                        break
                    time.sleep(0.1)
                else:
                    raise TimeoutError("No durable segments")
                app.kill()
                app.wait(timeout=15)
                saved = sum(counts())
                assert checkpoints.stat().st_size == 8 * 40
                assert not list(parts.glob(key + ".*.part*"))
                assert shared.stat().st_size == len(payload)
                file_id = shared.stat().st_ino
                damaged = 0
                if scenario == "corrupt":
                    index = next(i for i, n in enumerate(counts()) if n)
                    damaged = counts()[index]
                    offset = index * 1048576
                    with shared.open("r+b") as output:
                        output.seek(offset)
                        output.write(bytes([payload[offset] ^ 255]))
                assert not dest.exists() and 1048576 <= saved <= 1572864, saved
                if change:
                    version = 2
                gate.set()
                app = subprocess.Popen([exe], cwd=root, env=dict(os.environ, NOD_CONTROL_TOKEN=TOKEN))
                for _ in range(60):
                    try:
                        restored = next(t for t in api("downloads") if t["id"] == key)
                        break
                    except OSError:
                        time.sleep(0.5)
                else:
                    raise TimeoutError("Restart")
                assert restored["stage"] == "paused" and restored["downloaded_bytes"] == saved, restored
                assert not sent_after_restart
                api(f"downloads/{key}/resume", restart=True)
                done = wait_end(key)
                expected = payload[::-1] if change else payload
                assert done["stage"] == "completed" and dest.read_bytes() == expected
                assert done["sha256"] == hashlib.sha256(expected).hexdigest()
                transferred = sum(b-a+1 for a,b,_ in sent_after_restart)
                assert transferred == len(payload) - (0 if change else saved - damaged), sent_after_restart
                if not change:
                    assert file_id == dest.stat().st_ino and file_id, "Expected same-volume publication"
                assert not shared.exists() and not checkpoints.exists()
                assert all(tag == f'"v{version}"' for _,_,tag in sent_after_restart)
                assert not list(root.glob(".nod-*.partial"))
                print("Crash recovery", scenario, "damaged", damaged, saved, "saved,", transferred, "requested, changed:", change, flush=True)
            sys.exit(0)
        if "--ranges" in sys.argv:
            for path, headers in [
                ("downloads", {}),
                ("config", {"Origin": "https://example.test"}),
                ("config", {"Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
                ("downloads", {"Origin": "chrome-extension://enlmlckoogogingogokahnidoohokhog"}),
                ("downloads", {"Origin": "moz-extension://01234567-89ab-cdef-0123-456789abcdef"}),
            ]:
                try:
                    urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=5)
                    raise AssertionError("Unexpected access to " + path)
                except urllib.error.HTTPError as error:
                    assert error.code == 403
            browser = {"Origin": "moz-extension://01234567-89ab-cdef-0123-456789abcdef"}
            with urllib.request.urlopen(urllib.request.Request(base + "config", headers=browser), timeout=5) as res:
                assert res.headers["Access-Control-Allow-Origin"] == browser["Origin"]
                assert "download_dir" not in json.load(res)
            chrome = {"Origin": "chrome-extension://enlmlckoogogingogokahnidoohokhog"}
            with urllib.request.urlopen(urllib.request.Request(base + "config", headers=chrome), timeout=5) as res:
                assert res.headers["Access-Control-Allow-Origin"] == chrome["Origin"]
                assert "download_dir" not in json.load(res)
            synthetic = api("downloads", url=url+"ok.txt", filename="session.txt",
                            cookies="session=test-only", start_paused=True)
            assert "cookies" not in synthetic
            assert all("cookies" not in t for t in api("downloads"))
            print("Local access and cookie checks OK", flush=True)
            for mode in ("1", "8", "ignore", "adaptive", "stale"):
                name = f"ranges-{mode}.bin"
                start = time.monotonic()
                key = api("downloads", url=url + name, filename=name, segments={"1": 1, "adaptive": 2}.get(mode, 8))["id"]
                state = wait_end(key)
                dest = pathlib.Path(state["output_path"])
                print(mode, round(time.monotonic() - start, 2), dest.stat().st_size if dest.exists() else None,
                      dest.exists() and dest.read_bytes() == payload, flush=True)
                assert state["stage"] == "completed" and dest.read_bytes() == payload
                assert state["sha256"] == hashlib.sha256(payload).hexdigest()
            assert len(hits) == 8 and sorted(hits.values()) == [1]*7 + [2], hits
            print("8 blocks, 2 workers, one HTTP 429 recovered without repeating other blocks", flush=True)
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
