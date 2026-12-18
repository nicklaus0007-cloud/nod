package org.opendm.app

/** Fichiers « simples » (GIF, images, documents, archives) téléchargés tels quels, sans yt-dlp. */
object Files {
    private val fileExt = Regex(
        "\\.(gif|pdf|zip|rar|7z|tar|gz|apk|epub|docx?|xlsx?|pptx?|odt|ods|csv|txt|png|jpe?g|webp|svg|bmp|heic|exe|msi|dmg|iso|torrent)(\\?|#|$)",
        RegexOption.IGNORE_CASE
    )
    private val mediaExt = Regex(
        "\\.(mp4|m4v|webm|mkv|mov|avi|flv|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac|wav|3gp|ts)(\\?|#|$)",
        RegexOption.IGNORE_CASE
    )

    fun ext(u: String): String =
        u.substringBefore('#').substringBefore('?').substringAfterLast('/').substringAfterLast('.', "").lowercase()

    fun kind(u: String): String = when (ext(u)) {
        "gif" -> "GIF"
        "png", "jpg", "jpeg", "webp", "svg", "bmp", "heic" -> "Image"
        "pdf" -> "PDF"
        "zip", "rar", "7z", "tar", "gz" -> "Archive"
        "apk" -> "APK"
        "epub" -> "Livre"
        "doc", "docx", "odt", "txt" -> "Document"
        "xls", "xlsx", "ods", "csv" -> "Tableur"
        "ppt", "pptx" -> "Présentation"
        "mp3", "m4a", "flac", "wav" -> "Audio"
        else -> "Fichier"
    }

    /** Lien vers un fichier qui n'est pas une vidéo/un son à analyser. */
    fun isPlainFile(u: String): Boolean {
        val p = u.substringBefore('#')
        return fileExt.containsMatchIn(p) && !mediaExt.containsMatchIn(p)
    }

    /** Un téléchargement lancé par le site est-il une vidéo/un son (→ choix des qualités) ? */
    fun isMediaDownload(name: String, mime: String?): Boolean {
        val m = (mime ?: "").lowercase()
        if (m.startsWith("video/") || m.startsWith("audio/") || m.contains("mpegurl") || m.contains("dash+xml")) return true
        return mediaExt.containsMatchIn(name)
    }
}
