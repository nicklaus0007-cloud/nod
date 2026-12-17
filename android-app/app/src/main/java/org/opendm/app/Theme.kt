package org.opendm.app

import android.app.Activity
import android.content.Context
import android.util.TypedValue
import androidx.appcompat.app.AppCompatDelegate

/** Couleur d'un attribut du thème en cours (nodBg, nodAccent…). */
fun Context.nc(attr: Int): Int {
    val tv = TypedValue()
    theme.resolveAttribute(attr, tv, true)
    return tv.data
}

/**
 * Trois thèmes, règle 60-30-10 :
 *  60 = fond, 30 = cartes (nuance du fond), 10 = une seule couleur d'action.
 */
object NodTheme {
    const val SYSTEM = -1   // suit le téléphone (Clair ou Noir)
    const val LIGHT = 1
    const val DARK = 2      // Noir profond
    const val BLUE = 3      // Bleu NOD

    fun nightMode(choice: Int): Int = when (choice) {
        LIGHT -> AppCompatDelegate.MODE_NIGHT_NO
        DARK, BLUE -> AppCompatDelegate.MODE_NIGHT_YES
        else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
    }

    /** À appeler avant super.onCreate / setContentView. */
    fun apply(a: Activity, translucent: Boolean = false) {
        if (Settings.themeMode == BLUE)
            a.setTheme(if (translucent) R.style.Theme_OpenDM_Share_Blue else R.style.Theme_OpenDM_Blue)
    }
}
