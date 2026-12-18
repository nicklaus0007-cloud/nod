"""Compare NOD portable et prism-get sur des fichiers synthétiques en boucle locale."""
import hashlib
import os
import secrets
import statistics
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

payload = hashlib.shake_256(b"NOD synthetic fixture").digest(64 * 1024 * 1024)
requests = []
times = {}

class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 64

class Fixture(http.server.BaseHTTPRequestHandler):
    def handle(self):
        try:
            super().handle()
        except ConnectionResetError:
            pass
    protocol_version = "HTTP/1.1"
    def log_message(self, *args):
        pass
    def do_HEAD(self):
        self.reply(False)
    def do_GET(self):
        self.reply(True)
    def reply(self, body):
        data = payload
        span = self.headers.get("Range")
        self.send_response(206 if span else 200)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("ETag", '"stable"')
        if span:
            start,end = span[6:].split("-")
            a,b = int(start or 0),int(end or len(data)-1)
            b = min(b,len(data)-1)
            self.send_header("Content-Range",f"bytes {a}-{b}/{len(data)}")
            data = data[a:b+1]
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Type","application/octet-stream")
        self.end_headers()
        if body:
            mark = times[self.path]
            mark.setdefault("first",time.perf_counter())
            requests.append(span)

            for i in range(0,len(data),131072):
                try:
                    self.wfile.write(data[i:i+131072])
                except ConnectionError:
                    break
                mark["last"] = time.perf_counter()
                if rate_delay:
                    time.sleep(rate_delay)


def api(path, **body):
    req = urllib.request.Request(base + path, json.dumps(body).encode() if body else None,
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    with urllib.request.urlopen(req, timeout=10) as res:
        return json.load(res)


expected = hashlib.sha256(payload).hexdigest()
prism = pathlib.Path(sys.argv[1]).resolve()
rate_delay = 0
with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    root = pathlib.Path(tmp)
    exe = root / "OpenDM-Test.exe"
    shutil.copyfile("NOD.exe", exe)
    (root / "portable.txt").touch()
    store = root / "opendm-data"
    store.mkdir()
    server = Server(("127.0.0.1", 0), Fixture)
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
        time.sleep(1)
        for scenario,rate_delay in ([(f"fast{w}",0) for w in (8,4,16)] if sys.argv[1]=="local" else [("fast",0),("limited",0.025)]):
            workers = int(scenario[4:] or 8) if scenario.startswith("fast") else 8
            samples = {"NOD":[],"Prism":[]}
            for run,program in enumerate(["NOD"]*3 if sys.argv[1]=="local" else (["NOD","Prism","Prism","NOD"]*2+["NOD","Prism"])):
                name = scenario+str(run)+".bin"
                folder = root/name.replace(".bin","")
                folder.mkdir()
                requests.clear()
                dest = folder/name
                mark = times["/"+name] = {}
                started = time.perf_counter()
                if program == "NOD":
                    task = api("downloads", url=url+name,filename=name,output_dir=str(folder),segments=workers)
                    while time.perf_counter()-started < 90:
                        done = next(t for t in api("downloads") if t["id"]==task["id"])
                        mark.setdefault(done["stage"],time.perf_counter())
                        if done["stage"] in ("failed","completed"):
                            break
                        time.sleep(0.015)
                    assert done["stage"]=="completed", done["error"]
                    dest = pathlib.Path(done["output_path"])
                else:
                    subprocess.run([prism,url+name,"-o",folder,"-c","8","--sha256",expected],check=True,timeout=90)
                elapsed = time.perf_counter()-started
                assert dest.stat().st_size == len(payload)
                assert hashlib.sha256(dest.read_bytes()).hexdigest() == expected
                first,last = mark["first"]-started,mark["last"]-started
                print("Sample",scenario,program,round(elapsed,4),"seconds",len(requests),"GET",
                      "ms to first / sending / tail",round(first*1000),round((last-first)*1000),
                      round((elapsed-last)*1000),flush=True)
                dest.unlink()
                samples[program].append(elapsed)
            for program,results in samples.items():
                if not results: continue
                med = statistics.median(results)
                print("MEDIAN",sys.argv[2] if len(sys.argv)>2 else "NOD",scenario,program,round(med,4),"seconds",round(64/med,2),"MiB/s",flush=True)
    finally:
        app.terminate()
        app.wait()
        server.shutdown()
        server.server_close()
