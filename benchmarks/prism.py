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

class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 64

class Fixture(http.server.BaseHTTPRequestHandler):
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
            requests.append(span)

            for i in range(0,len(data),131072):
                try:
                    self.wfile.write(data[i:i+131072])
                except ConnectionError:
                    break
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
        for scenario,rate_delay in (("fast",0),("limited",0.025)):
            samples = {"NOD":[],"Prism":[]}
            for run,program in enumerate(["NOD","Prism","Prism","NOD","NOD","Prism"]):
                name = scenario+str(run)+".bin"
                folder = root/name.replace(".bin","")
                folder.mkdir()
                requests.clear()
                dest = folder/name
                started = time.perf_counter()
                if program == "NOD":
                    task = api("downloads", url=url+name,filename=name,output_dir=str(folder),segments=8)
                    while time.perf_counter()-started < 90:
                        done = next(t for t in api("downloads") if t["id"]==task["id"])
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
                print("Sample",scenario,program,round(elapsed,3),"seconds",len(requests),"GET",flush=True)
                samples[program].append(elapsed)
            for program,results in samples.items():
                med = statistics.median(results)
                print("MEDIAN",sys.argv[2] if len(sys.argv)>2 else "NOD",scenario,program,round(med,3),"seconds",round(64/med,2),"MiB/s",flush=True)
    finally:
        app.terminate()
        app.wait()
        server.shutdown()
        server.server_close()
