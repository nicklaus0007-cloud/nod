package org.opendm.app

import android.net.Uri

/** Petit bloqueur de pubs/pisteurs pour le navigateur intégré. */
object AdBlock {
    private val hosts = setOf(
        "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com",
        "google-analytics.com", "googletagmanager.com", "googletagservices.com", "adnxs.com",
        "taboola.com", "outbrain.com", "popads.net", "popcash.net", "propellerads.com",
        "propellerclick.com", "exoclick.com", "exosrv.com", "juicyads.com", "trafficjunky.net",
        "trafficjunky.com", "adsterra.com", "adsterratech.com", "hilltopads.net", "onclickads.net",
        "onclkds.com", "adcash.com", "mgid.com", "criteo.com", "criteo.net", "amazon-adsystem.com",
        "moatads.com", "scorecardresearch.com", "zedo.com", "revcontent.com", "a-ads.com",
        "clickadu.com", "realsrv.com", "tsyndicate.com", "magsrv.com", "ad-maven.com",
        "pubmatic.com", "rubiconproject.com", "openx.net", "adform.net", "smartadserver.com",
        "outbrainimg.com", "yieldmo.com", "media.net", "bidswitch.net", "casalemedia.com",
        "2mdn.net", "adsrvr.org", "quantserve.com", "hotjar.com", "pushame.com", "pushnest.com",
        "richpush.co", "evadav.com", "galaksion.com", "admaven.com", "trafficstars.com",
        "tsyndicate.net", "twinrdsrv.com", "adspyglass.com", "ero-advertising.com", "plugrush.com",
        "juicyads.me", "adxpansion.com", "popmyads.com", "clickaine.com", "adtng.com",
        "tjnk.com", "ht-cdn.trafficjunky.net", "ads.trafficjunky.net", "vast.yomedia.vn",
        "imasdk.googleapis.com", "pubads.g.doubleclick.net", "ad.doubleclick.net",
    )

    fun isAd(url: String): Boolean {
        val host = try { Uri.parse(url).host?.lowercase() } catch (_: Exception) { null } ?: return false
        var h: String = host
        while (true) {
            if (hosts.contains(h)) return true
            val dot = h.indexOf('.')
            if (dot < 0 || dot == h.lastIndexOf('.')) return false
            h = h.substring(dot + 1)
        }
    }

    private val adMediaRe = Regex(
        "(/ads?/|[/_.-]ads?[/_.-]|advert|preroll|pre-roll|midroll|vast|vpaid|creative|banner|sponsor|" +
            "trafficjunky|adtng|tjnk|adserv|adsrv|/promo|commercial)",
        RegexOption.IGNORE_CASE
    )

    /** Vidéo publicitaire (pré-roll, bannière vidéo…) : à ignorer. */
    fun isAdMedia(url: String): Boolean = isAd(url) || adMediaRe.containsMatchIn(url.substringBefore('?'))

    private val mediaExt = Regex(
        "\\.(mp4|m4v|webm|mkv|mov|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac|wav|3gp|ts)(\\?|$|#)",
        RegexOption.IGNORE_CASE
    )

    /** Repère les flux / fichiers média chargés par une page. */
    fun isMedia(url: String): Boolean {
        val path = url.substringBefore('#')
        if (!mediaExt.containsMatchIn(path)) return false
        // ignore les petits segments HLS/DASH (on garde le .m3u8 / .mpd maître)
        if (Regex("(seg|segment|frag|chunk|init)[-_]?\\d*\\.(ts|m4s|mp4)", RegexOption.IGNORE_CASE).containsMatchIn(path)) return false
        return true
    }
}
