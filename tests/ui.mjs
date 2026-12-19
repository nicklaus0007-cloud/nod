// Pilote la vraie fenêtre de NOD (copie portable temporaire, port et dossier à part).
// Usage : node tests/ui.mjs <playwright/index.mjs> <NOD.exe> [--online] [--recycle] [--shots <dossier>]
// --recycle : laisse un petit fichier d'essai dans la corbeille de Windows.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as tcp } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , playwright, source, ...flags] = process.argv;
const online = flags.includes("--online");
const shots = flags.includes("--shots") ? flags[flags.indexOf("--shots") + 1] : null;
const { chromium } = await import(pathToFileURL(playwright).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = async () => {
  const s = tcp().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  s.close();
  await once(s, "close");
  return port;
};
async function until(what, check, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error("Délai dépassé : " + what);
    await sleep(200);
  }
}

const body = randomBytes(300000);
// Gros fichier servi lentement, par morceaux : la reprise et les connexions se voient.
const BIG = 48 * 1024 * 1024;
const logo = await readFile(new URL("../public/nod.png", import.meta.url));
function big(req, res) {
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), BIG - 1) : BIG - 1;
  res.writeHead(range ? 206 : 200, { "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes",
    ETag: '"gros"', "Content-Length": end - start + 1, ...(range && { "Content-Range": `bytes ${start}-${end}/${BIG}` }) });
  if (req.method === "HEAD") return res.end();
  let left = end - start + 1;
  const timer = setInterval(() => {
    const n = Math.min(left, 65536);
    left -= n;
    res.write(Buffer.alloc(n, 7));
    if (!left) { clearInterval(timer); res.end(); }
  }, 90);
  res.on("close", () => clearInterval(timer));
}
const site = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path.startsWith("/gros")) return big(req, res);
  if (path === "/mini.png") return res.setHeader("Content-Type", "image/png").end(logo);
  if (/\.(zip|pdf|png|bin)$/.test(path)) {
    res.setHeader("Content-Type", "application/octet-stream");
    return setTimeout(() => res.end(body), path.startsWith("/lent") ? 3000 : 0);
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (path === "/galerie") return res.end(`<title>Galerie: essai</title><a href="/a.zip">Archive</a>
    <a href="/b.pdf">Notice</a><img src="/photo.png"><a href="/suite">Suite</a>`);
  if (path === "/suite") return res.end(`<a href="/c.zip">C</a><a href="/a.zip">A</a>`);
  res.statusCode = 404;
  res.end();
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const web = `http://127.0.0.1:${site.address().port}`;

// Fichier .torrent minimal de deux fichiers, sans traqueur.
const bencode = (v) => Buffer.isBuffer(v) ? Buffer.concat([Buffer.from(v.length + ":"), v])
  : typeof v === "string" ? bencode(Buffer.from(v))
  : typeof v === "number" ? Buffer.from(`i${v}e`)
  : Array.isArray(v) ? Buffer.concat([Buffer.from("l"), ...v.map(bencode), Buffer.from("e")])
  : Buffer.concat([Buffer.from("d"), ...Object.keys(v).sort().flatMap((k) => [bencode(k), bencode(v[k])]), Buffer.from("e")]);
const torrent = bencode({ info: {
  name: "Collection test", "piece length": 65536,
  pieces: createHash("sha1").update(Buffer.alloc(3000)).digest(),
  files: [{ length: 1000, path: ["film.mkv"] }, { length: 2000, path: ["bonus", "notes.txt"] }],
} });

const root = await mkdtemp(join(tmpdir(), "nod-ui-"));
const exe = join(root, "NOD-Test.exe");
const downloads = join(root, "recus");
const data = join(root, "opendm-data");
const token = randomBytes(32).toString("hex");
const [port, debug] = [await freePort(), await freePort()];
await copyFile(source, exe);
await copyFile(join(dirname(source), "WebView2Loader.dll"), join(root, "WebView2Loader.dll")).catch(() => {});
await mkdir(data);
await mkdir(downloads);
await writeFile(join(root, "portable.txt"), "");
await writeFile(join(data, "config.json"), JSON.stringify({
  download_dir: downloads, temp_dir: join(data, "parts"), default_segments: 4, max_concurrent_downloads: 3,
  bridge_port: port, overlay_position: "top-right", overlay_remember_position: true,
  intercept_extensions: ["zip"], auto_update_tools: false, show_complete: false,
}));
const launch = (...args) => spawn(exe, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: {
  // Profil à part : un NOD déjà ouvert utilise le profil habituel.
  ...process.env, NOD_CONTROL_TOKEN: token, WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}`,
} });
const api = async (path, options = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, { ...options,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...options.headers } });
  if (!res.ok) throw new Error(`${path} : HTTP ${res.status} ${await res.text()}`);
  return res.json();
};
const tasks = () => api("downloads");
const finished = (name) => until("fin de " + name, async () => {
  const t = (await tasks()).find((t) => t.filename === name);
  if (t?.stage === "failed") console.log(name, t.error_message);
  return t?.stage === "completed" && t;
}, 60000);
// Fenêtres visibles et nommées du programme testé (Windows en crée aussi d'invisibles, sans titre).
const probe = join(root, "fenetres.ps1");
await writeFile(probe, `param($Target)
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class W { delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
public static int Count(uint pid) { int n = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
var t = new StringBuilder(200); GetWindowText(h, t, 200);
if (p == pid && IsWindowVisible(h) && t.Length > 0) n++; return true; }, IntPtr.Zero); return n; } }
"@
[W]::Count($Target)`);
const visibleWindows = () => Number(execFileSync("powershell",
  ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", probe, String(app.pid)], { encoding: "utf8" }));

let app = launch("--hidden");
let errors = "";
app.stderr.on("data", (d) => (errors += d));
let browser;
const step = (text) => console.log("OK  " + text);
let failed = true;
try {
  await until("démarrage du pont local", () => api("config"), 60000);
  browser = await until("fenêtre principale", () => chromium.connectOverCDP(`http://127.0.0.1:${debug}`), 30000);
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  const main = await until("interface", () => pages().find((p) => !/intercept|fileinfo/i.test(p.url())));
  const problems = [];
  main.on("pageerror", (e) => problems.push(String(e)));
  const shot = async (page, name) => shots && page.screenshot({ path: join(shots, name + ".png") });
  await main.getByRole("button", { name: "Playlist ou site" }).waitFor();
  await sleep(1500);
  assert.equal(visibleWindows(), 0);
  step("lancement caché avec --hidden");

  // Second lancement sans lien : la fenêtre existante s'affiche.
  const second = launch();
  await once(second, "exit");
  await until("fenêtre montrée", () => visibleWindows() > 0);
  step("instance unique : le second lancement montre la fenêtre");

  const drop = (text, file) => main.evaluate(([text, file]) => {
    const dt = new DataTransfer();
    if (text) dt.setData("text/plain", text);
    if (file) dt.items.add(new File([new Uint8Array(file)], "essai.torrent"));
    for (const type of ["dragover", "drop"]) {
      document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, [text, file && [...file]]);

  await drop(`${web}/unique.zip`);
  await main.getByLabel(/Nom du fichier/).or(main.locator('input[value="unique.zip"]')).first().waitFor();
  await shot(main, "depot-lien");
  await main.locator(".modal button[type=submit]").click();
  await finished("unique.zip");
  // La fenêtre d'ajout s'est fermée : le fichier est sélectionné, ses détails sont affichés.
  await main.locator(".panel header", { hasText: "unique.zip" }).waitFor();
  step("un lien déposé : analysé, téléchargé et sélectionné");

  await until("fenêtre fermée", async () => !(await main.locator(".modal").count()));
  await drop(`${web}/un.zip\n${web}/deux.zip`);
  const lot = main.locator(".batch-modal textarea");
  await lot.waitFor();
  assert.equal((await lot.inputValue()).split("\n").length, 2);
  await main.locator(".batch-modal button[type=submit], .batch-modal .btn-primary").last().click();
  await Promise.all(["un.zip", "deux.zip"].map(finished));
  step("plusieurs liens déposés : lot téléchargé");
  await main.reload();

  await main.getByRole("button", { name: "Playlist ou site" }).click();
  const collect = main.locator(".collect-modal");
  await collect.getByRole("tab", { name: "Liens d’une page" }).click();
  await collect.getByLabel("Adresse").fill(web + "/galerie");
  await collect.getByRole("button", { name: "Chercher" }).click();
  await collect.getByText("photo.png").waitFor();
  assert.equal(await collect.locator(".pick-list label").count(), 3);
  await collect.locator(".torrent-all input").check();
  await shot(main, "page");
  await collect.getByRole("button", { name: /Télécharger 3/ }).click();
  for (const name of ["a.zip", "b.pdf", "photo.png"]) {
    const t = await finished(name);
    assert.ok(t.output_path.includes("\\Galerie essai\\"), t.output_path);
    assert.ok((await readFile(t.output_path)).equals(body));
  }
  step("liens et images d’une page, rangés dans un dossier");

  await until("fenêtre fermée", async () => !(await main.locator(".modal").count()));
  await main.getByRole("button", { name: "Playlist ou site" }).click();
  await collect.getByRole("tab", { name: "Site complet" }).click();
  await collect.getByLabel("Adresse").fill(web + "/galerie");
  await collect.getByRole("button", { name: "Chercher" }).click();
  await collect.getByText("2 page(s) visitée(s).").waitFor();
  assert.equal(await collect.locator(".pick-list label").count(), 4);
  await collect.getByRole("button", { name: "Fermer" }).click();
  step("aspirateur de site, deux pages suivies");

  await api("batch/prompt", { method: "POST", headers: { Authorization: "", Origin: "moz-extension://01234567-89ab-cdef-0123-456789abcdef" },
    body: JSON.stringify({ kind: "links", url: web + "/x", title: "Depuis Firefox", items: [
      { url: web + "/c.zip", title: "C" }, { url: "javascript:alert(1)", title: "non" }] }) });
  await collect.getByText("c.zip").waitFor();
  assert.equal(await collect.locator(".pick-list label").count(), 1);
  await collect.getByRole("button", { name: "Fermer" }).click();
  step("liste envoyée par l’extension");

  const invoke = (name, args) => main.evaluate(([n, a]) => window.__TAURI_INTERNALS__.invoke(n, a), [name, args]);
  const popup = async (what, action) => {
    const before = new Set(pages());
    await action();
    return until(what, () => pages().find((p) => !before.has(p)));
  };
  const info = await popup("fenêtre du torrent", () => drop("", torrent));
  await info.getByText("bonus/notes.txt").waitFor();
  assert.equal(await info.locator(".pick-list input:checked").count(), 2);
  await info.locator(".pick-list input").last().uncheck();
  await info.getByText("1 fichier(s) sur 2").waitFor();
  await shot(info, "torrent");
  await info.close().catch(() => {});
  step("fichier .torrent déposé : choix des fichiers");

  const linked = await popup("fenêtre du lien", async () => { await once(launch(web + "/argument.zip"), "exit"); });
  await linked.locator('input[value*="argument.zip"]').first().waitFor();
  await linked.close().catch(() => {});
  step("lien passé à NOD.exe");

  await main.getByRole("button", { name: "Paramètres" }).first().click();
  const startup = main.getByLabel(/Lancer NOD avec Windows/);
  await startup.waitFor();
  await main.getByLabel("Langues des sous-titres").fill("fr");
  await startup.check();
  await startup.scrollIntoViewIfNeeded();
  await shot(main, "reglages");
  await main.locator(".modal button[type=submit], .modal .btn-primary").last().click();
  await until("réglages enregistrés", async () => (await api("config")).subtitle_langs === "fr");
  await until("démarrage automatique", () => invoke("get_autostart"));
  await invoke("set_autostart", { enabled: false });
  assert.equal(await invoke("get_autostart"), false);
  step("réglages et lancement avec Windows (activé puis retiré)");

  // ---- Fenêtre principale ----
  const row = (name) => main.locator(".row-item", { hasText: name });
  const nav = (name) => main.locator(".side-nav .nav-item", { hasText: name });
  const counted = (what, name, n) => until(what, async () => (await nav(name).locator("small").innerText()).trim() === String(n));
  await main.getByRole("button", { name: "Galerie: essai" }).click();
  assert.equal(await main.locator(".row-item").count(), 3);
  step("la liste aspirée a son entrée dans « Listes et sites »");
  await nav("Tous").locator("button").first().click();

  await row("un.zip").click();
  await row("deux.zip").click({ modifiers: ["Control"] });
  await main.getByText("2 sélectionnés").waitFor();
  await main.keyboard.press("Delete");
  await counted("corbeille", "Corbeille", 2);
  await main.getByRole("button", { name: "Annuler" }).click();
  await counted("suppression annulée", "Corbeille", 0);
  await row("un.zip").click({ button: "right" });
  await main.getByRole("menuitem", { name: "Supprimer aussi le fichier…" }).waitFor();
  await shot(main, "menu");
  await main.getByRole("menuitem", { name: /^Supprimer\s*Suppr/ }).click();
  await counted("corbeille", "Corbeille", 1);
  await nav("Corbeille").locator("button").first().click();
  await row("un.zip").click();
  await shot(main, "corbeille");
  const kept = (await invoke("list_downloads")).length;
  await main.getByRole("button", { name: "Vider la corbeille" }).click();
  await main.locator(".modal button[type=submit]").click();
  await counted("corbeille vidée", "Corbeille", 0);
  assert.equal((await invoke("list_downloads")).length, kept);
  assert.ok((await stat(join(downloads, "un.zip"))).size, "le fichier terminé reste sur le disque");
  step("sélection, corbeille, annulation, suppression définitive");
  await nav("Tous").locator("button").first().click();

  await main.getByRole("button", { name: "Ajouter une file horaire" }).click();
  const soon = new Date(Date.now() + 5 * 3600e3), later = new Date(Date.now() + 6 * 3600e3);
  const hhmm = (d) => d.toTimeString().slice(0, 5);
  await main.getByLabel("Nom").fill("Essai nuit");
  await main.getByLabel("Début").fill(hhmm(soon));
  await main.getByLabel("Fin").fill(hhmm(later));
  await main.locator(".modal button[type=submit]").click();
  await nav("Essai nuit").waitFor();
  await main.getByRole("button", { name: /Suspendre la file/ }).click();
  await nav("suspendue").waitFor();
  await invoke("start_download", { request: { url: web + "/attente.zip", deferred: true } });
  await row("attente.zip").getByText("File suspendue").waitFor();
  await sleep(1200);
  assert.equal((await tasks()).find((t) => t.filename === "attente.zip").stage, "queued");
  await row("attente.zip").click({ button: "right" });
  await main.getByRole("menuitem", { name: "Déplacer vers la file" }).click();
  await main.getByRole("menuitem", { name: /Essai nuit/ }).click();
  await until("fichier planifié", async () => (await tasks()).find((t) => t.filename === "attente.zip").stage === "scheduled");
  await main.getByRole("button", { name: "Démarrer la file" }).click();
  await row("attente.zip").click({ button: "right" });
  await main.getByRole("menuitem", { name: "Déplacer vers la file" }).click();
  await main.getByRole("menuitem", { name: "File principale" }).click();
  await finished("attente.zip");
  step("files : suspendre, planifier, déplacer, démarrer");

  await main.getByRole("button", { name: "Ajouter une catégorie" }).click();
  await main.getByLabel("Nom").fill("Notices");
  await main.getByLabel(/Types de fichiers/).fill("pdf, .epub");
  await main.locator(".modal button[type=submit]").click();
  await main.locator(".heading h1", { hasText: "Notices" }).waitFor();
  assert.equal(await main.locator(".row-item").count(), 1);
  await nav("Tous").locator("button").first().click();
  await main.keyboard.press("Control+k");
  await main.keyboard.type("deux");
  await until("recherche", async () => (await main.locator(".row-item").count()) === 1);
  await main.keyboard.press("Escape");
  step("catégorie personnelle et recherche Ctrl+K");

  await invoke("patch_config", { patch: { show_complete: true } });
  await invoke("start_download", { request: { url: web + "/gros-film.bin", deferred: true, filename: "gros-film.bin",
    thumbnail: web + "/mini.png", duration_seconds: 734, quality: "1080p" } });
  await row("gros-film.bin").click();
  await row("gros-film.bin").locator(".thumb img").waitFor();
  await until("connexions visibles", async () => (await main.locator(".segments > div").count()) > 3 &&
    /Mo\/s|Ko\/s/.test(await main.locator(".segments").innerText()));
  await sleep(2500);
  const mini = await popup("mini-fenêtre", () => main.getByRole("button", { name: "Mini-fenêtre" }).click());
  await mini.getByText("gros-film.bin").waitFor();
  await mini.locator(".thumb img").waitFor();
  await shot(mini, "mini");
  await shot(main, "principale-sombre");
  await main.getByRole("tab", { name: "Débit" }).click();
  await shot(main, "debit");
  await main.getByRole("tab", { name: "Infos" }).click();
  await shot(main, "infos");
  await main.getByRole("tab", { name: "Connexions" }).click();
  await main.getByRole("button", { name: "Passer en mode clair" }).click();
  await shot(main, "principale-claire");
  await main.getByRole("button", { name: "Passer en mode sombre" }).click();
  await main.getByRole("button", { name: "Afficher en vignettes" }).click();
  await main.locator(".card").first().waitFor();
  await shot(main, "vignettes");
  await main.getByRole("button", { name: "Afficher en liste" }).click();
  const cdp = await main.context().newCDPSession(main);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 620, height: 640, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  assert.ok(await main.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "pas de débordement en fenêtre étroite");
  await shot(main, "etroite");
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await mini.getByRole("button", { name: "Fermer" }).click().catch(() => {});
  step("miniature, connexions, débit, mini-fenêtre");

  const ended = await until("fenêtre de fin", async () => {
    for (const p of pages()) if (p !== main && await p.locator(".complete").count()) return p;
  }, 40000);
  await ended.getByRole("heading", { name: "gros-film.bin" }).waitFor();
  // Le fichier précédent peut s'être terminé juste après l'activation de la fenêtre.
  const names = (await invoke("finished_tasks")).map((t) => t.filename);
  assert.equal(names.at(-1), "gros-film.bin");
  assert.equal(new Set(names).size, names.length);
  assert.match(await ended.locator("section p").innerText(), /48 Mo · terminé en .+ · moyenne .+\/s/);
  await shot(ended, "fin");
  await invoke("start_download", { request: { url: web + "/suivant.zip", deferred: true } });
  await ended.getByRole("heading", { name: "suivant.zip" }).waitFor();
  await ended.getByText(`${names.length + 1} / ${names.length + 1}`).waitFor();
  assert.equal(pages().length, 2);
  await ended.getByLabel("Ne plus afficher").check();
  await until("réglage enregistré", async () => (await api("config")).show_complete === false);
  await ended.getByRole("button", { name: "Fermer" }).click().catch(() => {});
  await until("fenêtre fermée", () => pages().length === 1);
  step("fenêtre de fin unique, deux fichiers, puis désactivée");

  if (flags.includes("--recycle")) {
    await row("suivant.zip").click({ button: "right" });
    await main.getByRole("menuitem", { name: "Supprimer aussi le fichier…" }).click();
    await main.locator(".modal button[type=submit]").click();
    await counted("corbeille", "Corbeille", 1);
    await assert.rejects(stat(join(downloads, "suivant.zip")));
    step("fichier envoyé à la corbeille de Windows");
  }

  if (online) {
    const report = await invoke("update_tools");
    console.log("    " + report.messages.join(" "));
    assert.ok(!report.failed, "mise à jour des outils");
    assert.ok((await stat(join(data, "tools", "yt-dlp.exe"))).size > 1e6);
    assert.match((await invoke("update_tools")).messages[0], /à jour/);
    step("yt-dlp et FFmpeg mis à jour et vérifiés");
    const list = await invoke("collect_playlist", { url: "https://www.youtube.com/playlist?list=PLFs4vir_WsTwEd-nJgVJCZPNL3HALHHpF" });
    assert.ok(list.items.length > 3 && list.items[0].title, JSON.stringify(list).slice(0, 300));
    step(`playlist YouTube : « ${list.title} », ${list.items.length} vidéos`);
    const url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
    const video = (await invoke("probe_url", { url })).formats[0];
    const added = await invoke("start_download", { request: { url, format_id: video.format_id, target_container: video.ext } });
    await nav("Tous").locator("button").first().click();
    const line = row(added.filename);
    await line.locator(".thumb img").waitFor({ timeout: 30000 });
    assert.match(await line.locator(".thumb small").innerText(), /^0:1\d$/);
    assert.match(await line.innerText(), /youtube\.com · \d+p/);
    await finished(added.filename);
    await line.click();
    await shot(main, "youtube");
    step("vidéo YouTube : miniature, durée et qualité affichées");
    console.log("    NOD :", JSON.stringify(await invoke("check_app_update")));
  }

  // Compte à rebours, annulation, puis fermeture réelle de NOD.
  await main.reload();
  const after = main.getByLabel("Action quand tout est terminé");
  await after.selectOption("quit");
  await api("downloads", { method: "POST", body: JSON.stringify({ url: web + "/lent1.zip" }) });
  await main.getByRole("alertdialog").waitFor({ timeout: 40000 });
  await shot(main, "compte-a-rebours");
  await main.getByRole("button", { name: "Annuler" }).click();
  await main.getByRole("alertdialog").waitFor({ state: "detached" });
  await until("action annulée", async () => (await invoke("get_after_all")).action === "nothing");
  await invoke("set_after_all", { action: "quit" });
  const exit = once(app, "exit");
  await api("downloads", { method: "POST", body: JSON.stringify({ url: web + "/lent2.zip" }) });
  await Promise.race([exit, sleep(100000).then(() => { throw new Error("NOD ne s’est pas fermé"); })]);
  step("action de fin : compte à rebours, annulation, fermeture");
  assert.deepEqual(problems, []);
  assert.ok(!errors.includes("Notification impossible"), errors);
  step("aucune erreur d’interface ni de notification");
  failed = false;
} catch (e) {
  console.error("ÉCHEC", e);
  console.error(errors.slice(-2000));
  if (browser && shots) for (const [i, p] of browser.contexts().flatMap((c) => c.pages()).entries()) {
    await p.screenshot({ path: join(shots, `echec-${i}.png`) }).catch(() => {});
  }
} finally {
  await browser?.close().catch(() => {});
  if (app.exitCode === null) {
    app.kill();
    await Promise.race([once(app, "exit"), sleep(5000)]);
  }
  site.closeAllConnections();
  site.close();
  await sleep(1000);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
}
process.exit(failed ? 1 : 0);
