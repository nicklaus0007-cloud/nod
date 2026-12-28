package org.nod.app

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.IBinder
import android.os.PowerManager
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import java.io.File
import java.util.concurrent.Executors

/**
 * Service de premier plan : exécute les téléchargements (yt-dlp + aria2c en 16 connexions),
 * gère pause / reprise / Wi-Fi uniquement et range les fichiers dans Téléchargements/NOD.
 */
class DownloadService : Service() {

    private val executor = Executors.newFixedThreadPool(3)
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        val id = intent?.getStringExtra(EXTRA_ID)
        if (id != null) {
            when (intent.action) {
                ACTION_CANCEL -> cancel(id)
                ACTION_PAUSE -> pause(id)
                else -> executor.execute { runJob(id) }
            }
        }
        stopIfIdle()
        return START_NOT_STICKY
    }

    private fun goForeground() {
        if (foreground) return
        val n = buildNotification("NOD", "Téléchargement en cours…", -1)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, n)
        }
        foreground = true
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NOD::dl").apply {
                setReferenceCounted(false)
                acquire(6 * 3600_000L)
            }
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(title: String, text: String, percent: Int): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_TAB, "progress"),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val b = NotificationCompat.Builder(this, App.CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setContentIntent(open)
        if (percent in 0..100) b.setProgress(100, percent, false) else b.setProgress(0, 0, true)
        return b.build()
    }

    private fun updateNotification(title: String, text: String, percent: Int) {
        try {
            getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(title, text, percent))
        } catch (_: Exception) {
        }
    }

    private fun pause(id: String) {
        DownloadStore.update(id) {
            if (it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED || it.status == DlItem.STATUS_WAITING) {
                it.status = DlItem.STATUS_PAUSED
                it.line = "En pause"
                it.speed = ""
            }
        }
        try { YoutubeDL.getInstance().destroyProcessById(id) } catch (_: Exception) {}
    }

    private fun cancel(id: String) {
        DownloadStore.update(id) {
            if (it.status != DlItem.STATUS_DONE) {
                it.status = DlItem.STATUS_CANCELED
                it.line = "Annulé"
            }
        }
        try { YoutubeDL.getInstance().destroyProcessById(id) } catch (_: Exception) {}
        File(cacheDir, "dl/$id").deleteRecursively()
    }

    private fun statusOf(id: String) = DownloadStore.get(id)?.status

    private fun isWifi(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }

    /** Attend le Wi-Fi si l'option est active. Renvoie false si le téléchargement a été annulé/mis en pause. */
    private fun waitForWifi(id: String): Boolean {
        while (Settings.wifiOnly && !isWifi()) {
            val st = statusOf(id)
            if (st != DlItem.STATUS_RUNNING && st != DlItem.STATUS_WAITING) return false
            DownloadStore.update(id, persist = false) { it.status = DlItem.STATUS_WAITING; it.stage = "En attente du Wi-Fi"; it.speed = "" }
            Thread.sleep(3000)
        }
        val st = statusOf(id)
        if (st != DlItem.STATUS_RUNNING && st != DlItem.STATUS_WAITING) return false
        DownloadStore.update(id, persist = false) { it.status = DlItem.STATUS_RUNNING; if (it.stage == "En attente du Wi-Fi") it.stage = "" }
        return true
    }

    private enum class Attempt { NORMAL, TURBO, X_EMBED }

    private fun runJob(id: String) {
        val item = DownloadStore.get(id) ?: return
        if (item.status != DlItem.STATUS_QUEUED) { stopIfIdle(); return }
        DownloadStore.update(id) {
            it.status = DlItem.STATUS_RUNNING; it.error = ""; it.line = ""
            it.speed = ""; it.sizeText = ""; it.stage = "Connexion au site…"; it.part = 0; it.eta = -1
        }
        val tmp = File(cacheDir, "dl/$id")
        tmp.mkdirs()
        val xPost = Links.isX(item.url)
        val cookieFile = if (xPost || Links.isX(item.referer)) null else CookieJar.writeFile(File(cacheDir, "cookies/$id.txt"), item.cookies, item.url)
        try {
            if (!waitForWifi(id)) return
            Engine.ensureInit(application)

            var lastError: Throwable? = null
            val attempts = when {
                xPost -> listOf(Attempt.NORMAL, Attempt.X_EMBED)
                Settings.turbo -> listOf(Attempt.TURBO, Attempt.NORMAL)
                else -> listOf(Attempt.NORMAL)
            }
            var ok = false
            if (item.mode == "file") {
                plainDownload(id, item, tmp)
                ok = true
            }
            for (attempt in attempts) {
                val turbo = attempt == Attempt.TURBO
                if (ok) break
                if (statusOf(id) != DlItem.STATUS_RUNNING) return
                try {
                    val req = buildRequest(item, tmp, cookieFile, turbo)
                    if (attempt == Attempt.X_EMBED) {
                        DownloadStore.update(id, persist = false) { it.stage = "Recherche dans la version publique de X…" }
                        req.addOption("--extractor-args", "twitter:api=syndication")
                    }
                    var lastUi = 0L
                    YoutubeDL.getInstance().execute(req, id, false) { progress, eta, line ->
                        val parsed = parseLine(id, line)
                        if (!parsed && progress > 0) {
                            DownloadStore.update(id, persist = false) { it.progress = progress; if (eta > 0) it.eta = eta }
                        }
                        val now = System.currentTimeMillis()
                        if (now - lastUi > 500) {
                            lastUi = now
                            val cur = DownloadStore.get(id)
                            if (cur != null) {
                                val txt = if (cur.stage.isNotBlank()) cur.stage
                                    else listOf(String.format("%.0f %%", cur.progress), cur.speed, if (cur.eta > 0) "reste " + fmtEta(cur.eta) else "")
                                        .filter { s -> s.isNotBlank() }.joinToString(" · ")
                                updateNotification(cur.title.ifBlank { "Téléchargement" }, txt, cur.progress.toInt())
                            }
                        }
                    }
                    ok = true
                    break
                } catch (e: YoutubeDL.CanceledException) {
                    throw e
                } catch (e: Throwable) {
                    lastError = e
                    // en mode accéléré, certains sites refusent les connexions multiples : on réessaie en normal
                    if (statusOf(id) == DlItem.STATUS_RUNNING && turbo) {
                        DownloadStore.update(id, persist = false) { it.stage = "Nouvel essai en mode normal…"; it.progress = 0f }
                    }
                }
            }
            var outputDir = tmp
            if (!ok && xPost && item.mode == "best" && statusOf(id) == DlItem.STATUS_RUNNING) {
                DownloadStore.update(id, persist = false) { it.stage = "Recherche du fichier MP4 public…" }
                val media = try { NoLogin.publicMp4(item.url) } catch (_: Exception) { null }
                if (statusOf(id) != DlItem.STATUS_RUNNING) return
                if (media != null) {
                    outputDir = File(tmp, "public-mp4")
                    outputDir.deleteRecursively()
                    outputDir.mkdirs()
                    val direct = DlItem(url = media, referer = item.url, mode = "file",
                        title = "X-" + Links.xStatusId(item.url), customName = item.customName)
                    plainDownload(id, direct, outputDir)
                    ok = true
                }
            }
            if (!ok) throw lastError ?: IllegalStateException("Échec")

            val files = outputDir.walkTopDown().filter { f ->
                (outputDir != tmp || f.parentFile != File(tmp, "public-mp4")) &&
                    f.isFile && !f.name.endsWith(".part") && !f.name.endsWith(".ytdl") &&
                    !f.name.endsWith(".temp") && !f.name.contains(".part-Frag") && !f.name.endsWith(".aria2")
            }.toList()
            if (files.isEmpty()) throw IllegalStateException("Aucun fichier reçu")

            val uris = mutableListOf<String>()
            val mimes = mutableListOf<String>()
            var total = 0L
            for (f in files) {
                val mime = mimeOf(f.name)
                total += f.length()
                uris.add(exportToDownloads(f, mime).toString()); mimes.add(mime)
            }
            DownloadStore.update(id) {
                it.status = DlItem.STATUS_DONE
                it.progress = 100f
                it.uris = uris; it.mimes = mimes
                it.totalBytes = total
                it.title = when {
                    it.customName.isNotBlank() -> it.customName
                    !Titles.looksLikeId(it.title) -> Titles.clean(it.title)
                    else -> files.first().nameWithoutExtension
                }
                it.line = ""; it.stage = ""; it.speed = ""
            }
            tmp.deleteRecursively()
        } catch (e: YoutubeDL.CanceledException) {
            if (statusOf(id) == DlItem.STATUS_RUNNING) DownloadStore.update(id) { it.status = DlItem.STATUS_CANCELED }
        } catch (e: Throwable) {
            val st = statusOf(id)
            if (st == DlItem.STATUS_RUNNING || st == DlItem.STATUS_WAITING) {
                DownloadStore.update(id) {
                    it.status = DlItem.STATUS_ERROR
                    it.stage = ""; it.speed = ""
                    it.error = friendlyError(e.message ?: e.javaClass.simpleName, xPost || Links.isX(item.referer))
                }
            }
        } finally {
            cookieFile?.delete()
            if (statusOf(id) == DlItem.STATUS_CANCELED || DownloadStore.get(id) == null) tmp.deleteRecursively()
            stopIfIdle()
        }
    }

    /** Fichier simple (photo, GIF, PDF, ZIP…) : téléchargement HTTP direct, avec progression. */
    private fun plainDownload(id: String, item: DlItem, dir: File) {
        val publicMp4 = Links.isX(item.referer) && Links.isXMp4(item.url)
        var url = item.url
        var conn: java.net.HttpURLConnection? = null
        for (hop in 0 until 6) {
            if (publicMp4 && !Links.isXMp4(url)) throw IllegalStateException("Redirection MP4 refusée")
            val c = java.net.URL(url).openConnection() as java.net.HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = 15000; c.readTimeout = 30000
            if (item.userAgent.isNotBlank()) c.setRequestProperty("User-Agent", item.userAgent)
            if (item.referer.isNotBlank() && item.referer != url) c.setRequestProperty("Referer", item.referer)
            if (!Links.isX(item.referer) && !Links.isX(url)) try { android.webkit.CookieManager.getInstance().getCookie(url)?.let { c.setRequestProperty("Cookie", it) } } catch (_: Throwable) {}
            val code = c.responseCode
            if (code in 300..399) {
                val loc = c.getHeaderField("Location") ?: break
                url = java.net.URL(java.net.URL(url), loc).toString(); c.disconnect(); continue
            }
            if (code >= 400) throw IllegalStateException("HTTP Error $code")
            conn = c; break
        }
        val c = conn ?: throw IllegalStateException("Trop de redirections")
        val total = c.contentLengthLong
        val ctype = c.contentType?.substringBefore(';')?.trim()?.lowercase() ?: ""
        if (publicMp4 && (c.responseCode != 200 || ctype !in setOf("video/mp4", "application/octet-stream"))) {
            c.disconnect()
            throw IllegalStateException("Réponse MP4 invalide")
        }
        var ext = if (publicMp4) "mp4" else if (ctype.isNotBlank() && ctype != "application/octet-stream" && !ctype.startsWith("text/html"))
            MimeTypeMap.getSingleton().getExtensionFromMimeType(ctype) ?: "" else ""
        if (ext.isBlank()) ext = Files.ext(url).takeIf { e -> e.length in 1..5 } ?: "bin"
        if (ext == "jpeg") ext = "jpg"
        val known = if (item.customName.isNotBlank()) item.customName else Titles.clean(item.title)
        val base = (if (!Titles.looksLikeId(known)) safeName(known).replace("%%", "%") else "")
            .ifBlank { android.webkit.URLUtil.guessFileName(url, null, null).substringBeforeLast('.') }.take(100)
        val out = File(dir, "$base.$ext")
        DownloadStore.update(id, persist = false) { it.stage = "" }
        var done = 0L
        var lastT = System.currentTimeMillis(); var lastB = 0L
        c.inputStream.use { input ->
            out.outputStream().use { o ->
                val buf = ByteArray(256 * 1024)
                while (true) {
                    if (statusOf(id) != DlItem.STATUS_RUNNING) throw IllegalStateException("Arrêté")
                    val n = input.read(buf)
                    if (n < 0) break
                    o.write(buf, 0, n); done += n
                    val now = System.currentTimeMillis()
                    if (now - lastT > 500) {
                        val bps = (done - lastB) * 1000 / (now - lastT)
                        lastT = now; lastB = done
                        DownloadStore.update(id, persist = false) {
                            if (total > 0) { it.progress = done * 100f / total; it.eta = if (bps > 0) (total - done) / bps else -1L }
                            it.speed = Probe.fmtSize(bps) + "/s"
                            it.sizeText = if (total > 0) Probe.fmtSize(total) else Probe.fmtSize(done)
                        }
                    }
                }
            }
        }
        c.disconnect()
        if (publicMp4 && (done < 12 || (total >= 0 && done != total) ||
                out.inputStream().use { input -> java.io.DataInputStream(input).run { readInt(); readInt() != 0x66747970 } })) {
            out.delete()
            throw IllegalStateException("Réponse MP4 invalide")
        }
    }

    private fun stopIfIdle() {
        if (DownloadStore.activeCount() == 0) {
            try { wakeLock?.release() } catch (_: Exception) {}
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
            stopSelf()
        }
    }

    override fun onDestroy() {
        try { wakeLock?.release() } catch (_: Exception) {}
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun exportToDownloads(src: File, mime: String): Uri {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, src.name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/NOD")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("Impossible d'écrire dans Téléchargements")
        resolver.openOutputStream(uri)!!.use { out -> src.inputStream().use { it.copyTo(out, 512 * 1024) } }
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        return uri
    }

    companion object {
        const val ACTION_START = "org.nod.START"
        const val ACTION_CANCEL = "org.nod.CANCEL"
        const val ACTION_PAUSE = "org.nod.PAUSE"
        const val EXTRA_ID = "id"
        private const val NOTIF_ID = 4242

        private fun send(context: Context, action: String, id: String) {
            val i = Intent(context, DownloadService::class.java).setAction(action).putExtra(EXTRA_ID, id)
            ContextCompat.startForegroundService(context, i)
        }

        // Démarrer le service pendant que l’activité de partage est encore visible.
        fun enqueueXShare(context: Context, text: String?, onQueued: (DlItem) -> Unit = {}): Boolean {
            val url = Links.publicXPost(text) ?: return false
            val item = DlItem(url = url)
            DownloadStore.add(item)
            start(context, item.id)
            onQueued(item)
            return true
        }

        fun start(context: Context, id: String) = send(context, ACTION_START, id)
        fun cancel(context: Context, id: String) = send(context, ACTION_CANCEL, id)
        fun pause(context: Context, id: String) = send(context, ACTION_PAUSE, id)

        private fun safeName(s: String): String =
            s.replace(Regex("[\\\\/:*?\"<>|\\n\\r\\t]"), " ").replace(Regex("\\s+"), " ").trim().take(120).replace("%", "%%")

        fun buildRequest(item: DlItem, outDir: File, cookieFile: File?, turbo: Boolean): YoutubeDLRequest {
            // YouTube : jamais l'adresse d'une playlist Mix (refusée) quand on veut une seule vidéo
            val r = YoutubeDLRequest(if (item.playlist) item.url else Links.engineUrl(item.url))
            // nom du fichier : nom choisi, sinon titre de la vidéo / de la page, sinon titre donné par le moteur
            val known = if (item.customName.isNotBlank()) item.customName else Titles.clean(item.title)
            val name = if (!item.playlist && !Titles.looksLikeId(known)) safeName(known).take(100) else "%(title).80B"
            r.addOption("-o", outDir.absolutePath + "/" + name + ".%(ext)s")
            r.addOption("--windows-filenames")
            r.addOption("--no-mtime")
            r.addOption("--newline")
            r.addOption("--continue")
            r.addOption("--retries", "10")
            r.addOption("--fragment-retries", "10")
            r.addOption("--socket-timeout", "20")
            r.addOption("--concurrent-fragments", "8")
            r.addOption("--no-warnings")
            if (Links.isX(item.url) && !item.playlist) {
                r.addOption("--ignore-config")
                r.addOption("--playlist-items", "1")
            }
            if (item.playlist) r.addOption("--yes-playlist") else r.addOption("--no-playlist")
            if (item.referer.isNotBlank() && item.referer != item.url) r.addOption("--referer", item.referer)
            if (item.userAgent.isNotBlank()) r.addOption("--user-agent", item.userAgent)
            if (cookieFile != null) r.addOption("--cookies", cookieFile.absolutePath)
            if (turbo) {
                // 16 connexions en parallèle pour les fichiers ; les flux HLS gardent 8 fragments simultanés
                r.addOption("--downloader", "libaria2c.so")
                r.addOption("--downloader", "m3u8:native")
                r.addOption(
                    "--downloader-args",
                    "aria2c:-x 16 -s 16 -k 1M -j 16 --file-allocation=none --max-tries=5 --retry-wait=2 --console-log-level=warn"
                )
            } else {
                r.addOption("--http-chunk-size", "10M")
            }

            when {
                item.mode == "gif" -> {
                    // GIF animé de bonne qualité : 15 images/s, 480 px de large, palette optimisée
                    r.addOption("-f", "bv*[height<=720]/b[height<=720]/bv*/b")
                    r.addOption("--recode-video", "gif")
                    r.addOption(
                        "--postprocessor-args",
                        "VideoConvertor:-an -vf fps=15,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer -loop 0"
                    )
                }
                item.mode == "m4a" -> {
                    r.addOption("-f", "ba[ext=m4a]/ba/b")
                    r.addOption("-x")
                    r.addOption("--audio-format", "m4a")
                }
                item.mode == "audio" -> {
                    r.addOption("-f", "ba/b")
                    r.addOption("-x")
                    r.addOption("--audio-format", "mp3")
                    r.addOption("--audio-quality", "0")
                }
                item.mode.toIntOrNull() != null -> {
                    val h = item.mode
                    r.addOption("-f", "bv*[height<=$h]+ba/b[height<=$h]/bv*+ba/b")
                    r.addOption("-S", "res,ext:mp4:m4a")
                    r.addOption("--merge-output-format", "mp4")
                }
                else -> {
                    r.addOption("-f", "bv*+ba/b")
                    r.addOption("-S", "res,ext:mp4:m4a")
                    r.addOption("--merge-output-format", "mp4")
                }
            }
            return r
        }

        fun mimeOf(name: String): String {
            val ext = name.substringAfterLast('.', "").lowercase()
            return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: when (ext) {
                "mkv" -> "video/x-matroska"
                "m4a" -> "audio/mp4"
                "opus" -> "audio/ogg"
                else -> "application/octet-stream"
            }
        }

        // [download]  45.3% of ~ 24.74MiB at  2.09MiB/s ETA 00:07
        private val nativeRe = Regex(
            "\\[download]\\s+([\\d.]+)%\\s+of\\s+~?\\s*([\\d.]+\\s*[KMGT]?i?B)(?:\\s+at\\s+(\\S+\\s*\\S*?/s))?(?:\\s+ETA\\s+(\\S+))?"
        )
        // [#2089b0 9.2MiB/24MiB(38%) CN:16 DL:2.1MiB ETA:7s]
        private val ariaRe = Regex(
            "\\[#\\w+\\s+([\\d.]+[KMGT]?i?B)/([\\d.]+[KMGT]?i?B)\\((\\d+)%\\)(?:\\s+CN:(\\d+))?(?:\\s+SD:\\d+)?(?:\\s+DL:([\\d.]+[KMGT]?i?B))?(?:\\s+ETA:(\\w+))?"
        )

        private fun fr(s: String): String = s.replace("GiB", " Go").replace("MiB", " Mo")
            .replace("KiB", " Ko").replace(Regex("(?<![KMG ])B"), " o").replace("/s", "/s")
            .replace("  ", " ").replace('.', ',').trim()

        private fun etaSeconds(s: String?): Long {
            if (s.isNullOrBlank() || s.startsWith("Unknown")) return -1
            if (s.contains(':')) {
                val parts = s.split(':').mapNotNull { it.toLongOrNull() }
                return parts.fold(0L) { acc, v -> acc * 60 + v }
            }
            var total = 0L
            Regex("(\\d+)([hms])").findAll(s).forEach { m ->
                val v = m.groupValues[1].toLong()
                total += when (m.groupValues[2]) { "h" -> v * 3600; "m" -> v * 60; else -> v }
            }
            return if (total > 0) total else -1
        }

        /** Lit une ligne du moteur (natif ou aria2c) : %, taille, débit, temps restant, étape. */
        fun parseLine(id: String, line: String): Boolean {
            ariaRe.find(line)?.let { m ->
                val done = m.groupValues[1]; val total = m.groupValues[2]
                val pct = m.groupValues[3].toFloatOrNull() ?: 0f
                val cn = m.groupValues[4].toIntOrNull() ?: 1
                val dl = m.groupValues[5]
                val eta = etaSeconds(m.groupValues[6])
                DownloadStore.update(id, persist = false) {
                    it.stage = ""; it.progress = pct; it.eta = eta; it.connections = cn
                    it.sizeText = fr(done) + " / " + fr(total)
                    it.speed = if (dl.isNotBlank()) fr(dl) + "/s" else ""
                    if (it.part == 0) it.part = 1
                }
                return true
            }
            nativeRe.find(line)?.let { m ->
                val pct = m.groupValues[1].toFloatOrNull() ?: 0f
                val total = m.groupValues[2]
                val speed = m.groupValues[3]
                val eta = etaSeconds(m.groupValues[4])
                val num = Regex("[\\d.]+").find(total)?.value?.toFloatOrNull()
                val unit = total.replace(Regex("[\\d.\\s]"), "")
                val done = if (num != null) String.format(java.util.Locale.US, "%.2f", num * pct / 100f) + unit else ""
                DownloadStore.update(id, persist = false) {
                    it.stage = ""; it.progress = pct; it.eta = eta
                    it.sizeText = fr(if (done.isNotBlank()) "$done / $total" else total)
                    it.speed = if (speed.isBlank() || speed.startsWith("Unknown")) "" else fr(speed)
                }
                return true
            }
            val stage = when {
                line.contains("Destination:") -> "PART"
                line.contains("[Merger]") -> "Fusion audio + vidéo…"
                line.contains("[ExtractAudio]") -> "Conversion en MP3…"
                line.contains("[VideoRemuxer]") || line.contains("[VideoConvertor]") -> "Conversion de la vidéo…"
                line.contains("[Fixup") -> "Finalisation…"
                else -> null
            } ?: return false
            DownloadStore.update(id, persist = false) {
                if (stage == "PART") {
                    it.part += 1; it.stage = ""; it.progress = 0f
                } else {
                    it.stage = stage; it.speed = ""; it.eta = -1
                }
            }
            return true
        }

        fun fmtEta(s: Long): String = when {
            s >= 3600 -> "${s / 3600} h ${(s % 3600) / 60} min"
            s >= 60 -> "${s / 60} min ${s % 60} s"
            else -> "$s s"
        }

        fun friendlyError(raw: String, xPost: Boolean = false): String {
            if (xPost || raw.contains("[twitter]", true)) {
                return when {
                    listOf("timeout", "timed out", "429", "resolve host", "network").any { raw.contains(it, true) } ->
                        "X est temporairement inaccessible. Vérifie le réseau ou réessaie plus tard."
                    raw.contains("MP4") -> "X a renvoyé un fichier vidéo incomplet ou invalide."
                    raw.contains("unavailable", true) || raw.contains("No video", true) ->
                        "X ne fournit aucune vidéo publique pour ce lien. Essaie une autre publication."
                    raw.contains("No space left", true) -> "Espace de stockage insuffisant."
                    else -> "Impossible de récupérer la vidéo publique sur X. Vérifie le lien ou réessaie plus tard."
                }
            }
            val last = raw.lines().map { it.trim() }.filter { it.isNotEmpty() }
                .lastOrNull { it.startsWith("ERROR") } ?: raw.lines().lastOrNull { it.isNotBlank() } ?: raw
            val msg = last.removePrefix("ERROR:").trim()
            val hint = when {
                msg.contains("Unsupported URL", true) ->
                    "\n→ Ouvre la page dans le navigateur, lance la vidéo puis touche la bulle rouge."
                msg.contains("Sign in", true) || msg.contains("login", true) || msg.contains("cookies", true) ->
                    "\n→ Ce site demande d'être connecté : connecte-toi dans le navigateur de l'appli puis réessaie."
                msg.contains("token=", true) || msg.contains("expir", true) || msg.contains("410", true) ->
                    "\n→ Le lien de la vidéo a expiré : touche ↻ pour refaire une capture automatique."
                msg.contains("DRM", true) -> "\n→ Contenu protégé (DRM) : impossible à télécharger."
                msg.contains("403", true) ->
                    "\n→ Le site refuse l'accès direct : lance la vidéo dans le navigateur (après la pub) puis réessaie."
                else -> "\n→ Réessaie, ou mets le moteur à jour (menu ⋮ du navigateur)."
            }
            return msg.take(400) + hint
        }
    }
}
