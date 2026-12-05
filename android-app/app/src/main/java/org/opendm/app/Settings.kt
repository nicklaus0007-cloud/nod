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
}
