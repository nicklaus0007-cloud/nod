# NOD — New Open Download

NOD est un gestionnaire de téléchargements inspiré d'IDM, construit avec **Rust** (`opendm-core`), **Tauri v2** (`src-tauri`), **React/TypeScript** (`src`) et une **extension navigateur Manifest V3** (`extension`).

## Architecture (6 étapes)

1. **Initialisation NOD** (`crates/opendm-core/src/config.rs`) : création des dossiers, chargement de la configuration et détection de `yt-dlp` et `ffmpeg`.
2. **Interception Web** (`extension/` + `crates/opendm-core/src/bridge.rs`) : extension Chrome/Edge/Firefox + serveur HTTP local (`127.0.0.1:45678`) qui intercepte les téléchargements et détecte les flux HLS (`.m3u8`), DASH (`.mpd`) et pages vidéo.
3. **Type de Contenu** (`crates/opendm-core/src/detector.rs`) : distinction automatique entre fichier standard (HTTP `HEAD`, `Accept-Ranges`) et flux streaming/YouTube.
4. **Téléchargement Fichiers / Traitement Streaming** :
   - *Fichiers standards* (`crates/opendm-core/src/downloader.rs`) : téléchargement multi-segments concurrent (jusqu'à 16 connexions) avec pause/reprise.
   - *Streaming & YouTube* (`crates/opendm-core/src/streaming.rs`) : sélection des formats (MP4, MKV, WebM, MP3, M4A, 4K/1080p/720p) via `yt-dlp` (flux publics non protégés par DRM).
5. **Assemblage et Muxing** (`crates/opendm-core/src/muxer.rs`) : fusion des segments `.part` et muxage vidéo/audio via `ffmpeg`.
6. **Post-traitement & Fichier Final** (`crates/opendm-core/src/postprocess.rs`) : nettoyage des fichiers temporaires, vérification d'intégrité et gestion des collisions de noms.

## Fonctions ajoutées en 0.7.0

- **Fenêtre principale** (`src/App.tsx`) : sélection multiple, tri, colonnes au choix, vignettes, menu du clic droit, recherche `Ctrl+K`, miniatures et durée des vidéos, détails par connexion, débit et informations du fichier.
- **Corbeille** : un élément supprimé reste 30 jours dans NOD. Le fichier terminé reste sur le disque, sauf choix contraire (corbeille de Windows).
- **Files** (`queue.rs`, `schedule.rs`) : file principale à suspendre ou démarrer, files horaires enregistrées, déplacement d'une file à l'autre.
- **Catégories personnelles** par extension, **listes et sites** regroupés.
- **Mini-fenêtre** et **fenêtre de fin** (`Monitor.tsx`, `CompleteWindow.tsx`).

## Fonctions ajoutées en 0.6.0

- **Windows** (`src-tauri/src/system.rs`) : lancement avec la session (`NOD.exe --hidden`), notifications, instance unique, action de fin (veille, arrêt, fermeture) avec 60 secondes pour annuler. `NOD.exe` accepte une adresse, un lien magnet ou un fichier `.torrent`.
- **Listes** (`crates/opendm-core/src/collect.rs`) : playlists et chaînes avec `yt-dlp`, liens d'une page, parcours d'un site (500 pages au maximum, une requête toutes les 250 ms).
- **Torrents** (`crates/opendm-core/src/torrent.rs`) : `librqbit`, sans port entrant ni UPnP. L'envoi s'arrête avec le téléchargement.
- **Mises à jour** (`crates/opendm-core/src/updates.rs`) : `yt-dlp` et `ffmpeg` vérifiés par SHA-256, NOD vérifié par signature Ed25519.

### Publier une mise à jour de NOD

NOD lit `nod-update.json` et `NOD.exe` dans la version GitHub `nod-windows`. La clé privée reste hors du dépôt.

```bash
cargo run -p opendm-core --bin sign-update -- sign <clé.pk8> 0.6.1 NOD.exe nod-update.json "Notes"
```

### Tester la vraie fenêtre

```bash
node tests/ui.mjs <playwright/index.mjs> <NOD.exe> [--online] [--recycle]
```

## Prérequis

- **Rust** (1.75+) & **Node.js** (20+)
- **yt-dlp** et **ffmpeg** dans le `PATH` (ou configurés dans *Paramètres*) pour le téléchargement streaming/YouTube et le muxing.
- Pour compiler l'application desktop **Tauri** sur Linux : `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`.

## Lancer le projet

### 1. Tests du moteur Rust
```bash
cargo test
```

### 2. Mode Serveur + Interface Web (sans compiler Tauri)
Terminal 1 (moteur + pont extension) :
```bash
cargo run --bin opendm-server
```
Terminal 2 (interface React) :
```bash
npm install
npm run dev
```
Ouvre ensuite `http://localhost:1420`.

### 3. Application Desktop Tauri (Windows / macOS / Linux)
```bash
npm install
npx tauri dev
# ou pour générer l'installateur :
npx tauri build
```

### 4. Installer l'extension navigateur (Chrome, Brave, Firefox)
- **Google Chrome / Brave** :
  1. Ouvre `chrome://extensions` (ou `brave://extensions`).
  2. Active le **Mode développeur**.
  3. Clique sur **Charger l'extension non empaquetée** et sélectionne le dossier `extension/`.
- **Mozilla Firefox** :
  1. Ouvre `about:debugging#/runtime/this-firefox`.
  2. Clique sur **Charger un module complémentaire temporaire…** et sélectionne `extension/manifest.json`.
