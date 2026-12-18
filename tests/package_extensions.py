"""Build unpacked and zipped extensions from the same reviewed files."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import zipfile

root = Path(__file__).resolve().parents[1]
src = root / "extension"
dest = Path(sys.argv[1])
key = (root / "tests/chromium-public-key.txt").read_text().strip()
digest = hashlib.sha256(base64.b64decode(key, validate=True)).hexdigest()[:32]
app_id = "".join(chr(97 + int(c,16)) for c in digest)
assert "chrome-extension://" + app_id in (root / "crates/opendm-core/src/bridge.rs").read_text("utf8")
for browser in ("Firefox", "Chromium"):
    manifest = json.loads((src / "manifest.json").read_text("utf8"))
    if browser == "Chromium":
        manifest.pop("browser_specific_settings")
        manifest["background"] = {"service_worker": "background.js"}
        manifest["description"] = manifest["description"].replace("Firefox", "Chrome ou Edge")
        manifest["key"] = key
        manifest["minimum_chrome_version"] = "110"
    name = "NOD-" + browser + "-" + manifest["version"]
    target = dest / name
    target.mkdir(exist_ok=True, parents=True)
    assets = ["background.js","content.js","popup.html","popup.js", *manifest["icons"].values()]
    files = {f: (src / f).read_bytes() for f in assets}
    files["manifest.json"] = (json.dumps(manifest, indent=2, ensure_ascii=False)+"\n").encode()
    with zipfile.ZipFile(dest / (name+".zip"), "w", zipfile.ZIP_DEFLATED) as z:
        for path, data in files.items():
            (target / path).parent.mkdir(exist_ok=True, parents=True)
            (target / path).write_bytes(data)
            z.writestr(path, data)
    with zipfile.ZipFile(dest / (name+".zip")) as z:
        assert all(z.read(path) == data for path, data in files.items())
    print(name, len(files), "files verified", app_id if browser == "Chromium" else "")
