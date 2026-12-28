package org.nod.app

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import org.json.JSONTokener
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Nettoyage des liens partagés par les applis (paramètres de pistage, formats courts). */
object Links {
    private val tracking = setOf("igsh", "igshid", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
        "si", "s", "t", "feature", "_r", "_t", "is_from_webapp", "sender_device", "share_app_id", "ref", "ref_src")

    fun extract(text: String?): String? = text?.let { Regex("https?://[^\\s\"'<>]+").find(it)?.value?.trimEnd('.', ',', ')') }

    fun clean(raw: String): String {
        val u = try { Uri.parse(raw) } catch (_: Exception) { return raw }
        val host = u.host?.lowercase() ?: return raw
        if (host.contains("youtube.") || host.contains("youtu.be")) return youtube(raw)
        if (u.query.isNullOrBlank()) return raw
        val b = u.buildUpon().clearQuery()
        for (k in u.queryParameterNames) {
            if (k.lowercase() in tracking) continue
            u.getQueryParameters(k).forEach { v -> b.appendQueryParameter(k, v) }
        }
        return b.build().toString()
    }

    /**
     * YouTube : renvoie l'adresse de la vidéo seule (watch?v=ID), y compris depuis
     * un lien de playlist « Mix » (list=RD…), youtu.be, shorts ou live.
     * Les vraies playlists (sans vidéo identifiable) sont laissées telles quelles.
     */
    fun youtube(raw: String): String {
        val u = try { Uri.parse(raw) } catch (_: Exception) { return raw }
        val host = u.host?.lowercase() ?: return raw
        if (!host.contains("youtube.") && !host.contains("youtu.be")) return raw
        val idRe = Regex("^[\\w-]{11}$")
        var id = u.getQueryParameter("v")
        if (id == null && host.contains("youtu.be")) id = u.pathSegments.firstOrNull()
        if (id == null) {
            val segs = u.pathSegments
            val i = segs.indexOfFirst { it == "shorts" || it == "live" || it == "embed" || it == "v" }
            if (i >= 0 && i + 1 < segs.size) id = segs[i + 1]
        }
        if (id == null) {
            // playlist Mix : list=RD + identifiant de la vidéo de départ
            val list = u.getQueryParameter("list") ?: ""
            if (list.startsWith("RD") && list.length >= 13) {
                val cand = list.takeLast(11)
                if (idRe.matches(cand)) id = cand
            }
        }
        return if (id != null && idRe.matches(id)) "https://www.youtube.com/watch?v=$id" else raw
    }

    fun isInstagram(u: String) = Regex("(^|\\.)instagram\\.com/", RegexOption.IGNORE_CASE).containsMatchIn(u)
    private val xPost = Regex(
        """https?://(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com/(?:(?:i/web|[a-z0-9_]+)/status(?:es)?|status(?:es)?)/([0-9]{1,20})(?:/video/([1-9][0-9]*))?/?(?:[?#].*)?""",
        RegexOption.IGNORE_CASE
    )

    fun isX(u: String) = xPost.matches(u)

    // Une seule URL sans paramètres de suivi, en conservant le numéro de la vidéo choisie.
    fun publicXPost(text: String?): String? {
        val normalized = text.orEmpty().replace(Regex("""[\u200B-\u200F\u2066-\u2069\uFEFF]"""), "")
        val match = Regex("""https?://[^\s"'<>]+""", RegexOption.IGNORE_CASE)
            .findAll(normalized)
            .mapNotNull { xPost.matchEntire(it.value.trimEnd('.', ',', ')', ']', '!', '…', '»', '”', '。', '）')) }
            .firstOrNull() ?: return null
        val index = match.groupValues[2]
        return "https://x.com/i/status/" + match.groupValues[1] +
            (if (index.isEmpty() || index == "1") "" else "/video/$index")
    }

    // /video/1 impose au moteur une entrée média parfois absente, même si
    // la publication contient une vidéo intégrée. Lire la première vidéo disponible.
    fun engineUrl(url: String): String =
        if (isX(url)) publicXPost(url) ?: url else youtube(url)

    fun isXMp4(url: String): Boolean = try {
        val uri = java.net.URI(url)
        uri.scheme == "https" && uri.rawAuthority == "video.twimg.com" &&
            uri.path.endsWith(".mp4", ignoreCase = true)
    } catch (_: Exception) { false }

    fun isTikTok(u: String) = u.contains("tiktok.com", true)

    fun instagramCode(u: String): String? = Regex("instagram\\.com/(?:[\\w.]+/)?(?:p|reel|reels|tv)/([\\w-]+)").find(u)?.groupValues?.get(1)
    fun xStatusId(u: String): String? = xPost.matchEntire(u)?.groupValues?.get(1)
}

/**
 * Récupération sans compte : quand le moteur exige une connexion (Instagram surtout),
 * on lit la version publique de la publication et on en extrait la vidéo.
 */
object NoLogin {
    class Found(
        val urls: List<String>, val title: String, val thumb: String, val referer: String,
        val images: List<String> = emptyList(), val gifs: Set<String> = emptySet(),
    )

    fun resolve(ctx: Context, url: String): Found? {
        return try {
            when {
                Links.isX(url) -> resolveX(url)
                Links.isInstagram(url) -> {
                    val code = Links.instagramCode(url)
                    val embed = if (code != null) "https://www.instagram.com/p/$code/embed/captioned/" else url
                    capture(ctx, embed, url)
                }
                else -> capture(ctx, url, url)
            }
        } catch (_: Throwable) { null }
    }

    /** X / Twitter seul, sans navigateur invisible (rapide). */
    fun x(url: String): Found? = try { resolveX(url) } catch (_: Throwable) { null }

    // Dernier essai natif sur les données publiques de X, sans navigateur ni compte.
    fun publicMp4(post: String): String? {
        val id = Links.xStatusId(post) ?: return null
        if (Links.engineUrl(post).contains("/video/")) return null // garder la sélection explicite
        val api = "https://cdn.syndication.twimg.com/tweet-result?id=$id&lang=fr&token=" + syndicationToken(id)
        val c = URL(api).openConnection() as HttpURLConnection
        return try {
            c.instanceFollowRedirects = false
            c.connectTimeout = 6000
            c.readTimeout = 9000
            c.setRequestProperty("Accept", "application/json")
            if (c.responseCode != 200) return null
            val body = JSONObject(c.inputStream.bufferedReader().use { it.readText() })
            if (body.optString("id_str", id) != id) return null
            parseX(body)?.urls?.firstOrNull { Links.isXMp4(it) }
        } finally {
            c.disconnect()
        }
    }

    /** Dernières erreurs des passerelles X, affichées si rien n'a marché (diagnostic). */
    @Volatile var lastXError: String = ""

    /**
     * X / Twitter : passerelles publiques (pas de compte nécessaire pour les posts publics).
     * fxtwitter en premier (vxtwitter est souvent bloqué par une page anti-robot),
     * puis son adresse de secours, vxtwitter et enfin l'API officielle des intégrations X.
     */
    private fun resolveX(url: String): Found? {
        val id = Links.xStatusId(url) ?: return null
        val errors = mutableListOf<String>()
        val sources = listOf(
            "fxtwitter" to "https://api.fxtwitter.com/status/$id",
            "fixupx" to "https://api.fixupx.com/status/$id",
            "vxtwitter" to "https://api.vxtwitter.com/Twitter/status/$id",
            "x.com" to "https://cdn.syndication.twimg.com/tweet-result?id=$id&lang=fr&token=" + syndicationToken(id),
        )
        for ((name, api) in sources) {
            try {
                val c = URL(api).openConnection() as HttpURLConnection
                c.connectTimeout = 12000; c.readTimeout = 15000
                c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) NOD")
                c.setRequestProperty("Accept", "application/json")
                val code = c.responseCode
                if (code !in 200..299) { errors.add("$name HTTP $code"); c.disconnect(); continue }
                val body = c.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
                val found = parseX(JSONObject(body))
                if (found != null) { lastXError = ""; return found }
                errors.add("$name : pas de média")
            } catch (e: Throwable) {
                errors.add("$name : " + (e.javaClass.simpleName.ifBlank { "erreur" }))
            }
        }
        lastXError = errors.joinToString(", ")
        return null
    }

    /** Jeton demandé par l'API des intégrations X (calcul identique à celui du site). */
    private fun syndicationToken(id: String): String = try {
        val v = id.toDouble() / 1e15 * Math.PI
        val ip = v.toLong()
        val sb = StringBuilder(java.lang.Long.toString(ip, 36)).append('.')
        var frac = v - ip
        repeat(11) { frac *= 36; val d = frac.toInt(); sb.append(Character.forDigit(d, 36)); frac -= d }
        sb.toString().replace(Regex("(0+|\\.)"), "")
    } catch (_: Exception) { "a" }

    private fun parseX(o: JSONObject): Found? {
        val urls = mutableListOf<String>()
        val images = mutableListOf<String>()
        val gifs = mutableSetOf<String>()
        var thumb = ""
        // format vxtwitter
        o.optJSONArray("media_extended")?.let { arr ->
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                when (m.optString("type")) {
                    "video" -> urls.add(m.optString("url"))
                    "gif" -> { urls.add(m.optString("url")); gifs.add(m.optString("url")) }
                    "image" -> images.add(m.optString("url"))
                }
                if (thumb.isBlank()) thumb = m.optString("thumbnail_url")
            }
        }
        // format fxtwitter / fixupx
        o.optJSONObject("tweet")?.optJSONObject("media")?.optJSONArray("videos")?.let { arr ->
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                urls.add(m.optString("url"))
                if (m.optString("type") == "gif") gifs.add(m.optString("url"))
                if (thumb.isBlank()) thumb = m.optString("thumbnail_url")
            }
        }
        o.optJSONObject("tweet")?.optJSONObject("media")?.optJSONArray("photos")?.let { arr ->
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.optString("url")?.let { images.add(it) }
        }
        // format API des intégrations X (syndication)
        o.optJSONArray("mediaDetails")?.let { arr ->
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                val type = m.optString("type")
                if (type == "photo") { images.add(m.optString("media_url_https")); continue }
                val variants = m.optJSONObject("video_info")?.optJSONArray("variants") ?: continue
                var best = ""; var bestRate = -1
                for (j in 0 until variants.length()) {
                    val v = variants.optJSONObject(j) ?: continue
                    if (v.optString("content_type") != "video/mp4") continue
                    val rate = v.optInt("bitrate", 0)
                    if (rate > bestRate) { bestRate = rate; best = v.optString("url") }
                }
                if (best.isNotBlank()) { urls.add(best); if (type == "animated_gif") gifs.add(best) }
                if (thumb.isBlank()) thumb = m.optString("media_url_https")
            }
        }
        if (urls.isEmpty()) {
            o.optJSONObject("video")?.optJSONArray("variants")?.let { variants ->
                val mp4 = (0 until variants.length()).mapNotNull { variants.optJSONObject(it) }
                    .filter { Links.isXMp4(it.optString("src")) }
                    .maxByOrNull { it.optInt("bitrate", 0) }
                if (mp4 != null) urls.add(mp4.optString("src"))
            }
        }
        val tweet = o.optJSONObject("tweet")
        val text = o.optString("text").ifBlank { tweet?.optString("text") ?: "" }
        val user = o.optString("user_name").ifBlank {
            tweet?.optJSONObject("author")?.optString("name") ?: o.optJSONObject("user")?.optString("name") ?: ""
        }
        val list = urls.filter { u -> u.startsWith("http") }.distinct()
        val pics = images.filter { u -> u.startsWith("http") }.distinct()
        if (list.isEmpty() && pics.isEmpty()) return null
        val title = listOf(user, text.take(80)).filter { s -> s.isNotBlank() }.joinToString(" - ")
        if (thumb.isBlank()) thumb = pics.firstOrNull() ?: ""
        return Found(list, title, thumb, "https://x.com/", pics, gifs)
    }

    private const val SCAN_JS = """(function(){
var r={title:'',thumb:'',urls:[]};
try{var m=document.querySelector('meta[property="og:title"]');r.title=(m&&m.content)||document.title||'';}catch(e){}
try{var c=document.querySelector('.Caption,.CaptionUsername');if(c&&!r.title)r.title=c.innerText;}catch(e){}
try{var t=document.querySelector('meta[property="og:image"]');if(t)r.thumb=t.content;var p=document.querySelector('video');if(p&&p.poster)r.thumb=r.thumb||p.poster;}catch(e){}
try{document.querySelectorAll('video').forEach(function(v){v.muted=true;try{v.play();}catch(e){}});}catch(e){}
try{document.querySelectorAll('video,video source').forEach(function(v){var s=v.currentSrc||v.src;if(s&&s.indexOf('http')===0)r.urls.push(s);});}catch(e){}
try{var og=document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"]');og.forEach(function(m){if(m.content)r.urls.push(m.content);});}catch(e){}
try{var h=document.documentElement.innerHTML;var re=/https?:(?:\\\/|\/){2}[^"'\s<>]+?\.(?:mp4|m3u8)[^"'\s<>]*/g;var mm=h.match(re)||[];mm.forEach(function(u){u=u.replace(/\\\//g,'/').replace(/\\u0026/g,'&').replace(/&amp;/g,'&');r.urls.push(u);});}catch(e){}
return JSON.stringify(r);})()"""

    /** Ouvre la page dans un navigateur invisible et récupère les vidéos qu'elle charge. */
    @SuppressLint("SetJavaScriptEnabled")
    private fun capture(ctx: Context, pageUrl: String, referer: String, timeoutMs: Long = 15000): Found? {
        val found = Collections.synchronizedSet(LinkedHashSet<String>())
        var title = ""
        var thumb = ""
        val latch = CountDownLatch(1)
        var web: WebView? = null
        var polls = 0
        App.main.post {
            val w = WebView(ctx.applicationContext)
            web = w
            w.layout(0, 0, 720, 1280)
            val s = w.settings
            s.javaScriptEnabled = true
            s.domStorageEnabled = true
            s.mediaPlaybackRequiresUserGesture = false
            w.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    val u = request.url.toString()
                    if (AdBlock.isAd(u)) return WebResourceResponse("text/plain", "utf-8", java.io.ByteArrayInputStream(ByteArray(0)))
                    if (!AdBlock.isAdMedia(u) && AdBlock.isMedia(u)) found.add(u)
                    return null
                }
            }
            val poll = object : Runnable {
                override fun run() {
                    if (latch.count == 0L) return
                    polls++
                    w.evaluateJavascript(SCAN_JS) { raw ->
                        try {
                            val str = JSONTokener(raw).nextValue()
                            if (str is String) {
                                val o = JSONObject(str)
                                if (title.isBlank()) title = o.optString("title")
                                if (thumb.isBlank()) thumb = o.optString("thumb")
                                val arr = o.optJSONArray("urls")
                                if (arr != null) for (i in 0 until arr.length()) found.add(arr.optString(i))
                            }
                        } catch (_: Exception) {
                        }
                        // on laisse 1 passage de plus pour récupérer la meilleure source
                        if (usable(found).isNotEmpty() && polls >= 3) latch.countDown()
                        else App.main.postDelayed(this, 900)
                    }
                }
            }
            w.loadUrl(pageUrl)
            App.main.postDelayed(poll, 1500)
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        latch.countDown()
        App.main.post { web?.stopLoading(); web?.destroy() }
        val urls = usable(found)
        if (urls.isEmpty()) return null
        return Found(urls, title, thumb, referer)
    }

    /** Garde les fichiers vidéo complets (pas les morceaux, ni les pubs). */
    private fun usable(set: Set<String>): List<String> = synchronized(set) { set.toList() }
        .filter { u -> u.startsWith("http") && !u.contains("bytestart=") && !u.contains("blob:") && !AdBlock.isAdMedia(u) }
        .distinct()
        .sortedBy { u -> if (u.contains(".m3u8")) 0 else 1 }
}
