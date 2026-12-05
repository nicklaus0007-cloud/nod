package org.opendm.app

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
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
 * Service de premier plan : exécute les téléchargements yt-dlp, affiche la
 * progression et range les fichiers dans Téléchargements/OpenDM.
 */
class DownloadService : Service() {

    private val executor = Executors.newFixedThreadPool(2)
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        val id = intent?.getStringExtra(EXTRA_ID)
        when (intent?.action) {
            ACTION_CANCEL -> if (id != null) cancel(id)
            else -> if (id != null) executor.execute { runJob(id) }
        }
        stopIfIdle()
        return START_NOT_STICKY
    }

    private fun goForeground() {
        if (foreground) return
        val n = buildNotification("OpenDM", "Téléchargement en cours…", -1)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, n)
        }
        foreground = true
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenDM::dl").apply {
                setReferenceCounted(false)
                acquire(6 * 3600_000L)
            }
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(title: String, text: String, percent: Int): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_TAB, "list"),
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

    private fun cancel(id: String) {
        try { YoutubeDL.getInstance().destroyProcessById(id) } catch (_: Exception) {}
        DownloadStore.update(id) {
            if (it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED) {
                it.status = DlItem.STATUS_CANCELED
                it.line = "Annulé"
            }
        }
    }

    private fun runJob(id: String) {
        val item = DownloadStore.get(id) ?: return
        if (item.status == DlItem.STATUS_CANCELED) { stopIfIdle(); return }
        DownloadStore.update(id) {
            it.status = DlItem.STATUS_RUNNING; it.progress = 0f; it.error = ""; it.line = "Préparation…"
            it.speed = ""; it.sizeText = ""; it.stage = "Connexion au site…"; it.part = 0; it.eta = -1
        }
        val tmp = File(cacheDir, "dl/$id")
        try {
            tmp.deleteRecursively(); tmp.mkdirs()
            Engine.ensureInit(application)

            val cookieFile = CookieJar.writeFile(File(cacheDir, "cookies/$id.txt"), item.cookies, item.url)
            val req = buildRequest(item, tmp, cookieFile)
            var lastUi = 0L
            YoutubeDL.getInstance().execute(req, id, false) { progress, eta, line ->
                val stageChanged = parseLine(id, line)
                val now = System.currentTimeMillis()
                if (stageChanged || now - lastUi > 400) {
                    lastUi = now
                    DownloadStore.update(id, persist = false) {
                        if (progress >= 0) it.progress = progress
                        if (eta >= 0) it.eta = eta
                        it.line = cleanLine(line)
                    }
                    val cur = DownloadStore.get(id)
                    val txt = if (cur != null && cur.stage.isNotBlank()) cur.stage
                        else listOf(String.format("%.0f %%", progress.coerceAtLeast(0f)), cur?.speed ?: "", if (eta > 0) "reste " + fmtEta(eta) else "")
                            .filter { s -> s.isNotBlank() }.joinToString(" · ")
                    updateNotification(item.title.ifBlank { "Téléchargement" }, txt, progress.toInt())
                }
            }

            val files = tmp.walkTopDown().filter { f ->
                f.isFile && !f.name.endsWith(".part") && !f.name.endsWith(".ytdl") &&
                    !f.name.endsWith(".temp") && !f.name.contains(".part-Frag")
            }.toList()
            if (files.isEmpty()) throw IllegalStateException("Aucun fichier reçu")

            val uris = mutableListOf<String>()
            val mimes = mutableListOf<String>()
            for (f in files) {
                val mime = mimeOf(f.name)
                val uri = exportToDownloads(f, mime)
                uris.add(uri.toString()); mimes.add(mime)
            }
            DownloadStore.update(id) {
                it.status = DlItem.STATUS_DONE
                it.progress = 100f
                it.uris = uris; it.mimes = mimes
                if (it.title.isBlank() || it.title == it.url) it.title = files.first().nameWithoutExtension
                it.line = if (files.size > 1) "${files.size} fichiers · Téléchargements/OpenDM" else "Enregistré dans Téléchargements/OpenDM"
            }
        } catch (e: YoutubeDL.CanceledException) {
            DownloadStore.update(id) { it.status = DlItem.STATUS_CANCELED; it.line = "Annulé" }
        } catch (e: Throwable) {
            val current = DownloadStore.get(id)
            if (current?.status != DlItem.STATUS_CANCELED) {
                DownloadStore.update(id) {
                    it.status = DlItem.STATUS_ERROR
                    it.error = friendlyError(e.message ?: e.javaClass.simpleName)
                }
            }
        } finally {
            tmp.deleteRecursively()
            File(cacheDir, "cookies/$id.txt").delete()
            stopIfIdle()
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
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/OpenDM")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("Impossible d'écrire dans Téléchargements")
        resolver.openOutputStream(uri)!!.use { out -> src.inputStream().use { it.copyTo(out, 256 * 1024) } }
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        return uri
    }

    companion object {
        const val ACTION_START = "org.opendm.START"
        const val ACTION_CANCEL = "org.opendm.CANCEL"
        const val EXTRA_ID = "id"
        private const val NOTIF_ID = 4242

        fun start(context: Context, id: String) {
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_START).putExtra(EXTRA_ID, id)
            ContextCompat.startForegroundService(context, i)
        }

        fun cancel(context: Context, id: String) {
            val i = Intent(context, DownloadService::class.java).setAction(ACTION_CANCEL).putExtra(EXTRA_ID, id)
            ContextCompat.startForegroundService(context, i)
        }

        fun buildRequest(item: DlItem, outDir: File, cookieFile: File?): YoutubeDLRequest {
            val r = YoutubeDLRequest(item.url)
            r.addOption("-o", outDir.absolutePath + "/%(title).80B [%(id).20B].%(ext)s")
            r.addOption("--windows-filenames")
            r.addOption("--no-mtime")
            r.addOption("--newline")
            r.addOption("--retries", "10")
            r.addOption("--fragment-retries", "10")
            r.addOption("--concurrent-fragments", "4")
            r.addOption("--no-warnings")
            if (item.playlist) r.addOption("--yes-playlist") else r.addOption("--no-playlist")
            if (item.referer.isNotBlank()) r.addOption("--referer", item.referer)
            if (item.userAgent.isNotBlank()) r.addOption("--user-agent", item.userAgent)
            if (cookieFile != null) r.addOption("--cookies", cookieFile.absolutePath)

            when (item.mode) {
                "audio" -> {
                    r.addOption("-f", "ba/b")
                    r.addOption("-x")
                    r.addOption("--audio-format", "mp3")
                    r.addOption("--audio-quality", "0")
                }
                else -> if (item.mode.toIntOrNull() != null) {
                    val h = item.mode
                    r.addOption("-f", "bv*[height<=$h]+ba/b[height<=$h]/bv*+ba/b")
                    r.addOption("-S", "res,ext:mp4:m4a")
                    r.addOption("--merge-output-format", "mp4")
                } else {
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

        private val progressRe = Regex(
            "\\[download]\\s+([\\d.]+)%\\s+of\\s+~?\\s*([\\d.]+\\s*[KMGT]?i?B)(?:\\s+at\\s+(\\S+\\s*\\S*?/s))?(?:\\s+ETA\\s+(\\S+))?"
        )

        private fun frUnits(s: String): String = s.replace("GiB", " Go").replace("MiB", " Mo")
            .replace("KiB", " Ko").replace("B/s", "o/s").replace("  ", " ").replace('.', ',').trim()

        /** Lit une ligne de yt-dlp : débit, taille, étape. Renvoie true si l'étape a changé. */
        fun parseLine(id: String, line: String): Boolean {
            var changed = false
            val m = progressRe.find(line)
            if (m != null) {
                val pct = m.groupValues[1].toFloatOrNull() ?: 0f
                val total = m.groupValues[2]
                val speed = m.groupValues[3]
                val num = Regex("[\\d.]+").find(total)?.value?.toFloatOrNull()
                val unit = total.replace(Regex("[\\d.\\s]"), "")
                val done = if (num != null) String.format("%.1f", num * pct / 100f) + unit else ""
                DownloadStore.update(id, persist = false) {
                    if (it.stage.isNotBlank()) changed = true
                    it.stage = ""
                    it.sizeText = frUnits(if (done.isNotBlank()) "$done / $total" else total)
                    it.speed = if (speed.isBlank() || speed.startsWith("Unknown")) "" else frUnits(speed)
                }
                return changed
            }
            val stage = when {
                line.contains("[download] Destination:") -> "PART"
                line.contains("[Merger]") -> "Fusion audio + vidéo…"
                line.contains("[ExtractAudio]") -> "Conversion en MP3…"
                line.contains("[VideoRemuxer]") || line.contains("[VideoConvertor]") -> "Conversion de la vidéo…"
                line.contains("[FixupM3u8]") || line.contains("[Fixup") -> "Finalisation…"
                line.contains("[hlsnative]") || line.contains("[dashsegments]") -> "Téléchargement du flux…"
                else -> null
            } ?: return false
            DownloadStore.update(id, persist = false) {
                if (stage == "PART") {
                    it.part += 1
                    it.stage = ""
                    it.progress = 0f
                } else {
                    it.stage = stage
                    it.speed = ""
                }
            }
            return true
        }

        fun fmtEta(s: Long): String = if (s >= 3600) "${s / 3600} h ${(s % 3600) / 60} min"
            else if (s >= 60) "${s / 60} min ${s % 60} s" else "$s s"

        fun cleanLine(line: String): String =
            line.replace(Regex("^\\[[a-zA-Z0-9_:]+]\\s*"), "").trim().take(140)

        fun friendlyError(raw: String): String {
            val last = raw.lines().map { it.trim() }.filter { it.isNotEmpty() }
                .lastOrNull { it.startsWith("ERROR") } ?: raw.lines().lastOrNull { it.isNotBlank() } ?: raw
            val msg = last.removePrefix("ERROR:").trim()
            val hint = when {
                msg.contains("Unsupported URL", true) ->
                    "\n→ Site non reconnu par le lien : ouvre-le dans l'onglet Navigateur, lance la vidéo puis appuie sur Télécharger."
                msg.contains("Sign in", true) || msg.contains("login", true) || msg.contains("cookies", true) ->
                    "\n→ Ce site demande d'être connecté : connecte-toi dans l'onglet Navigateur puis télécharge depuis là."
                msg.contains("DRM", true) ->
                    "\n→ Contenu protégé (DRM) : impossible à télécharger."
                msg.contains("HTTP Error 403", true) ->
                    "\n→ Accès refusé : réessaie depuis l'onglet Navigateur, ou mets le moteur à jour (menu ⋮)."
                else -> "\n→ Essaie « Mettre à jour le moteur » (menu ⋮), puis Réessayer."
            }
            return msg.take(400) + hint
        }
    }
}
