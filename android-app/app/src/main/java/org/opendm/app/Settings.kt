package org.opendm.app

import androidx.appcompat.app.AppCompatDelegate

/** Réglages de l'appli (préférences locales). */
object Settings {
    private val p get() = App.instance.getSharedPreferences("settings", 0)

    var adblock: Boolean
        get() = p.getBoolean("adblock", true)
        set(v) = p.edit().putBoolean("adblock", v).apply()

    var wifiOnly: Boolean
        get() = p.getBoolean("wifi_only", false)
        set(v) = p.edit().putBoolean("wifi_only", v).apply()

    /** Téléchargement accéléré : jusqu'à 16 connexions simultanées (aria2c). */
    var turbo: Boolean
        get() = p.getBoolean("turbo", true)
        set(v) = p.edit().putBoolean("turbo", v).apply()

    /** -1 = comme le téléphone, 1 = clair, 2 = sombre */
    var themeMode: Int
        get() = p.getInt("theme", AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM)
        set(v) = p.edit().putInt("theme", v).apply()

    /** Partage depuis une autre appli : télécharger tout de suite en meilleure qualité, sans fenêtre. */
    var shareDirect: Boolean
        get() = p.getBoolean("share_direct", false)
        set(v) = p.edit().putBoolean("share_direct", v).apply()

    /** Proposer de télécharger un lien copié en ouvrant l'appli. */
    var clipboardDetect: Boolean
        get() = p.getBoolean("clipboard_detect", true)
        set(v) = p.edit().putBoolean("clipboard_detect", v).apply()

    /** Moteur du navigateur intégré : "chrome" (WebView du téléphone) ou "firefox" (GeckoView). */
    var engine: String
        get() = p.getString("engine", "chrome") ?: "chrome"
        set(v) = p.edit().putString("engine", v).apply()

    /** Moteur de recherche de la barre d'adresse. */
    var search: String
        get() = p.getString("search", "google") ?: "google"
        set(v) = p.edit().putString("search", v).apply()

    val searchEngines = listOf(
        "google" to "Google",
        "duckduckgo" to "DuckDuckGo",
        "bing" to "Bing",
        "qwant" to "Qwant",
        "startpage" to "Startpage",
        "brave" to "Brave Search",
        "ecosia" to "Ecosia",
    )

    fun searchUrl(q: String): String {
        val e = android.net.Uri.encode(q)
        return when (search) {
            "duckduckgo" -> "https://duckduckgo.com/?q=$e"
            "bing" -> "https://www.bing.com/search?q=$e"
            "qwant" -> "https://www.qwant.com/?q=$e"
            "startpage" -> "https://www.startpage.com/do/search?q=$e"
            "brave" -> "https://search.brave.com/search?q=$e"
            "ecosia" -> "https://www.ecosia.org/search?q=$e"
            else -> "https://www.google.com/search?q=$e"
        }
    }
}
