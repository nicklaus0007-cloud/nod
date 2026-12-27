package org.nod.app

import android.app.Application
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future

/**
 * Analyse des formats disponibles, mise en cache et lancée à l'avance
 * (dès que la bulle devient rouge) pour que la fenêtre des formats s'ouvre vite.
 */
object Probe {
    class Opt(val label: String, val size: Long, val mode: String, val target: String)
    class Result(
        val title: String, val thumb: String, val duration: Int,
        val opts: List<Opt>, val error: String?,
    )

    private val pool = Executors.newFixedThreadPool(3)
    private val futures = ConcurrentHashMap<String, Future<Result>>()
    private val stamps = ConcurrentHashMap<String, Long>()

    /** Oublie toutes les analyses (rafraîchissement de page, nouvel essai). */
    fun invalidateAll() { futures.clear(); stamps.clear() }

    fun request(
        app: Application, target: String, referer: String, ua: String, cookies: String,
        streams: List<String>, titleHint: String,
    ): Future<Result> {
        // la clé dépend aussi des vidéos captées : après un rafraîchissement, nouvelle analyse
        val key = target + "|" + streams.sorted().hashCode()
        val stamp = stamps[key] ?: 0L
        futures[key]?.let { f ->
            val fresh = System.currentTimeMillis() - stamp < 90_000L
            if (!f.isDone) return f
            val ok = try { f.get().opts.isNotEmpty() } catch (_: Exception) { false }
            if (ok && fresh) return f
        }
        val f = pool.submit(Callable { run(app, target, referer, ua, if (Links.isX(target)) "" else cookies, streams, titleHint) })
        futures[key] = f
        stamps[key] = System.currentTimeMillis()
        if (futures.size > 30) futures.keys.take(10).forEach { k -> futures.remove(k) }
        return f
    }

    private fun run(
        app: Application, target: String, referer: String, ua: String, cookies: String,
        streams: List<String>, titleHint: String,
    ): Result {
        var error: String? = null
        try {
            Engine.ensureInit(app)
            val yt = Links.engineUrl(target)
            val info = YoutubeDL.getInstance().getInfo(baseRequest(app, yt, referer, ua, cookies))
            val opts = optionsFrom(info, yt).toMutableList()
            if (opts.isNotEmpty()) {
                // X : on ajoute aussi les photos de la publication
                if (Links.isX(target)) NoLogin.resolve(app, target)?.let { f -> addPhotos(opts, f.images) }
                return Result(Titles.best(info.title, titleHint), info.thumbnail ?: "", info.duration, opts, null)
            }
        } catch (e: Throwable) {
            error = DownloadService.friendlyError(e.message ?: "Erreur inconnue", Links.isX(target))
        }
        // repli sans compte (Instagram, X, TikTok…) : on lit la version publique de la publication
        var streamList = streams
        var title = titleHint
        var thumb = ""
        var ref = referer
        var fromNoLogin = false
        var trusted: Set<String> = emptySet()
        var images: List<String> = emptyList()
        var gifs: Set<String> = emptySet()
        // X : la passerelle publique est tentée même si des vidéos ont été captées dans la page
        // (publications « sensibles » que le moteur déclare « unavailable » sans compte).
        val isX = Links.isX(target)
        if (streamList.isEmpty() || isX) {
            val f = if (streamList.isEmpty()) NoLogin.resolve(app, target) else NoLogin.x(target)
            fromNoLogin = f != null && streamList.isEmpty()
            if (f != null) {
                trusted = f.urls.toSet()
                streamList = (f.urls + streamList).distinct()
                images = f.images
                gifs = f.gifs
                if (Titles.looksLikeId(Titles.clean(title))) title = f.title
                thumb = f.thumb
                if (ref.isBlank()) ref = f.referer
            }
        }
        // repli : les vidéos captées pendant la lecture
        val opts = mutableListOf<Opt>()
        for (s in streamList.take(4)) {
            if (s.contains(".m3u8") || s.contains(".mpd")) {
                try {
                    val info = YoutubeDL.getInstance().getInfo(baseRequest(app, s, ref, ua, cookies))
                    opts.addAll(optionsFrom(info, s).filter { o -> o.mode != "audio" })
                } catch (_: Throwable) {
                    opts.add(Opt("FLUX", 0, "best", s))
                }
            } else {
                val size = headSize(s, ref, ua)
                if (!fromNoLogin && s !in trusted && size in 1 until 3_000_000L) continue // trop petit : sûrement une pub
                if (s in gifs) {
                    // GIF de X (en réalité une petite vidéo muette) : GIF animé en premier choix
                    opts.add(Opt("GIF", 0, "gif", s))
                    opts.add(Opt("MP4", size, "best", s))
                } else opts.add(Opt("MP4", size, "best", s))
            }
        }
        val hasVideo = opts.isNotEmpty()
        if (hasVideo && gifs.isEmpty()) {
            val src = opts.first().target
            opts.add(Opt("GIF", 0, "gif", src))
            opts.add(Opt("MP3", 0, "audio", src))
            opts.add(Opt("M4A", 0, "m4a", src))
        }
        addPhotos(opts, images)
        if (opts.isNotEmpty()) {
            return Result(Titles.clean(title), thumb, 0, opts.distinctBy { o -> o.label + o.target }, null)
        }
        var msg = error ?: "Aucune vidéo trouvée sur cette page"
        if (isX && NoLogin.lastXError.isNotBlank()) msg += "\n(Passerelles X : " + NoLogin.lastXError + ")"
        return Result(titleHint, "", 0, emptyList(), msg)
    }

    private fun baseRequest(app: Application, url: String, referer: String, ua: String, cookies: String): YoutubeDLRequest {
        val req = YoutubeDLRequest(url)
        req.addOption("--no-playlist")
        req.addOption("--no-warnings")
        req.addOption("--socket-timeout", "12")
        if (referer.isNotBlank() && referer != url) req.addOption("--referer", referer)
        if (ua.isNotBlank()) req.addOption("--user-agent", ua)
        CookieJar.writeFile(File(app.cacheDir, "cookies/probe-" + url.hashCode() + ".txt"), cookies, url)?.let { f ->
            req.addOption("--cookies", f.absolutePath)
        }
        return req
    }

    private fun optionsFrom(info: com.yausername.youtubedl_android.mapper.VideoInfo, target: String): List<Opt> {
        val formats = info.formats ?: arrayListOf()
        fun sz(f: com.yausername.youtubedl_android.mapper.VideoFormat) = if (f.fileSize > 0) f.fileSize else f.fileSizeApproximate
        val audio = formats.filter { f -> f.vcodec == "none" && f.acodec != null && f.acodec != "none" }
        val audioSize = audio.maxOfOrNull { f -> sz(f) } ?: 0L
        val byHeight = formats.filter { f -> f.height > 0 && f.vcodec != "none" }
            .groupBy { f -> f.height }.toSortedMap(compareByDescending { h -> h })
        val opts = mutableListOf<Opt>()
        for ((h, list) in byHeight) {
            val best = list.maxOfOrNull { f -> sz(f) } ?: 0L
            val hasAudio = list.any { f -> f.acodec != null && f.acodec != "none" }
            opts.add(Opt("${h}P", best + if (hasAudio || best == 0L) 0L else audioSize, h.toString(), target))
        }
        if (opts.isEmpty()) {
            val s = if (info.fileSize > 0) info.fileSize else info.fileSizeApproximate
            opts.add(Opt("MEILLEURE", s, "best", target))
        }
        // pas de piste son (GIF de X, Giphy, Tenor…) : on propose d'abord le GIF animé
        val silent = formats.isNotEmpty() && formats.none { f -> f.acodec != null && f.acodec != "none" }
        if (silent) {
            opts.add(0, Opt("GIF", 0, "gif", target))
            return opts
        }
        opts.add(Opt("GIF", 0, "gif", target))
        opts.add(Opt("MP3", audioSize, "audio", target))
        opts.add(Opt("M4A", audioSize, "m4a", target))
        return opts
    }

    private fun addPhotos(opts: MutableList<Opt>, images: List<String>) {
        images.forEachIndexed { i, u ->
            val big = if (u.contains("pbs.twimg.com") && !u.contains("name=")) u + (if (u.contains('?')) "&" else "?") + "name=orig" else u
            opts.add(Opt(if (images.size > 1) "PHOTO ${i + 1}" else "PHOTO", 0, "file", big))
        }
    }

    fun headSize(u: String, referer: String, ua: String): Long = try {
        val c = URL(u).openConnection() as HttpURLConnection
        c.requestMethod = "HEAD"
        c.connectTimeout = 5000; c.readTimeout = 5000
        if (ua.isNotBlank()) c.setRequestProperty("User-Agent", ua)
        if (referer.isNotBlank()) c.setRequestProperty("Referer", referer)
        android.webkit.CookieManager.getInstance().getCookie(u)?.let { ck -> c.setRequestProperty("Cookie", ck) }
        c.connect()
        val len = c.contentLengthLong
        c.disconnect()
        if (len > 0) len else 0L
    } catch (_: Exception) { 0L }

    fun fmtSize(b: Long): String = when {
        b <= 0 -> ""
        b >= 1_073_741_824L -> String.format("%.2f Go", b / 1_073_741_824.0)
        b >= 1_048_576L -> String.format("%.2f Mo", b / 1_048_576.0)
        else -> String.format("%.0f Ko", b / 1024.0)
    }
}
