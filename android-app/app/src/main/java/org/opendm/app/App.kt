package org.opendm.app

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatDelegate
import com.yausername.aria2c.Aria2c
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import kotlin.concurrent.thread

/**
 * Démarrage de l'appli : prépare le moteur yt-dlp + FFmpeg (embarqués dans l'APK)
 * et met yt-dlp à jour automatiquement (indispensable pour YouTube & co).
 */
class App : Application() {

    override fun onCreate() {
        super.onCreate()
        instance = this
        // le moteur Firefox lance ses propres processus : on n'initialise l'appli que dans le processus principal
        if (getProcessName() != packageName) return
        AppCompatDelegate.setDefaultNightMode(NodTheme.nightMode(Settings.themeMode))
        createChannel()
        DownloadStore.load(this)
        thread(name = "opendm-init") {
            try {
                Engine.ensureInit(this)
                Engine.autoUpdate(this, force = false)
            } catch (_: Throwable) {
            }
        }
    }

    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        val ch = NotificationChannel(CHANNEL_ID, "Téléchargements", NotificationManager.IMPORTANCE_LOW)
        ch.setShowBadge(false)
        nm.createNotificationChannel(ch)
    }

    companion object {
        const val CHANNEL_ID = "opendm_downloads"
        lateinit var instance: App
            private set
        val main = Handler(Looper.getMainLooper())
    }
}

object Engine {
    private val lock = Any()

    @Volatile var ready = false
        private set
    @Volatile var status: String = "Préparation du moteur…"
        private set
    @Volatile var statusOk = false
        private set

    private val listeners = mutableListOf<() -> Unit>()

    fun addListener(l: () -> Unit) { synchronized(listeners) { listeners.add(l) } }
    fun removeListener(l: () -> Unit) { synchronized(listeners) { listeners.remove(l) } }

    private fun setStatus(text: String, ok: Boolean) {
        status = text
        statusOk = ok
        val copy = synchronized(listeners) { listeners.toList() }
        App.main.post { copy.forEach { it() } }
    }

    /** Bloquant : à appeler hors du thread principal. */
    fun ensureInit(app: Application) {
        synchronized(lock) {
            if (ready) return
            try {
                YoutubeDL.getInstance().init(app)
                FFmpeg.getInstance().init(app)
                try { Aria2c.getInstance().init(app) } catch (_: Throwable) { }
                ready = true
                setStatus("Moteur prêt · yt-dlp " + (YoutubeDL.getInstance().versionName(app) ?: ""), true)
            } catch (e: Throwable) {
                setStatus("Erreur moteur : " + (e.message ?: e.javaClass.simpleName), false)
                throw e
            }
        }
    }

    /** Met yt-dlp à jour (au plus toutes les 12 h, sauf si force). Bloquant. */
    fun autoUpdate(app: Application, force: Boolean): String {
        val prefs = app.getSharedPreferences("engine", 0)
        val last = prefs.getLong("last_update", 0L)
        if (!force && System.currentTimeMillis() - last < 12L * 3600_000L) return "déjà à jour"
        ensureInit(app)
        setStatus("Mise à jour du moteur…", true)
        return try {
            val res = YoutubeDL.getInstance().updateYoutubeDL(app, YoutubeDL.UpdateChannel.STABLE)
            prefs.edit().putLong("last_update", System.currentTimeMillis()).apply()
            val v = YoutubeDL.getInstance().versionName(app) ?: ""
            setStatus("Moteur prêt · yt-dlp $v", true)
            if (res == YoutubeDL.UpdateStatus.DONE) "Moteur mis à jour ($v)" else "Moteur déjà à jour ($v)"
        } catch (e: Throwable) {
            val v = YoutubeDL.getInstance().versionName(app) ?: ""
            setStatus("Moteur prêt · yt-dlp $v (mise à jour impossible)", true)
            "Mise à jour impossible : " + (e.message ?: "erreur réseau")
        }
    }
}
