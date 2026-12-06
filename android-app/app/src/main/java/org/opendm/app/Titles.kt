package org.opendm.app

/** Nettoie les titres de pages pour en faire de vrais noms de fichiers. */
object Titles {
    /** « Ma vidéo - YouTube », « Ma vidéo | Pornhub.com », « (3) Ma vidéo » → « Ma vidéo » */
    fun clean(raw: String?): String {
        var t = (raw ?: "").replace(Regex("\\s+"), " ").trim()
        t = t.replace(Regex("^\\(\\d+\\)\\s*"), "")
        // retire le nom du site en fin de titre
        for (sep in listOf(" - ", " – ", " — ", " | ", " • ", " · ")) {
            val i = t.lastIndexOf(sep)
            if (i > 0) {
                val tail = t.substring(i + sep.length).trim()
                if (tail.length <= 30 && tail.split(' ').size <= 4) t = t.substring(0, i).trim()
            }
        }
        return t.trim().trim('-', '|', '–', '—', ' ')
    }

    /** Vrai si le texte ressemble à un identifiant technique plutôt qu'à un titre. */
    fun looksLikeId(t: String?): Boolean {
        val s = (t ?: "").trim()
        if (s.isBlank()) return true
        if (s.startsWith("http")) return true
        if (!s.contains(' ') && Regex("^[\\w~.%=+-]{6,}$").matches(s) && s.any { it.isDigit() }) return true
        return Regex("^(videoplayback|master|index|playlist|manifest|video|media|chunklist)(\\.\\w+)?$", RegexOption.IGNORE_CASE).matches(s)
    }

    /** Choisit le meilleur titre entre celui du moteur et celui de la page. */
    fun best(engine: String?, page: String?): String {
        val e = clean(engine)
        val p = clean(page)
        return when {
            !looksLikeId(e) -> e
            !looksLikeId(p) -> p
            e.isNotBlank() -> e
            else -> p
        }
    }
}
