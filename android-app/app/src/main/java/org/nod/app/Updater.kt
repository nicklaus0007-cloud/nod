package org.nod.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.widget.ProgressBar
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import org.json.JSONArray
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * Mise à jour intégrée : compare la version installée avec la dernière version publiée
 * sur GitHub (releases « apk-N »), télécharge le nouvel APK puis ouvre l'installateur Android.
 */
object Updater {
    private const val RELEASES = "https://api.github.com/repos/nicklaus0007-cloud/nod/releases?per_page=15"
    private const val PREFS = "nod_update"
    private const val CHECK_EVERY_MS = 6 * 3600 * 1000L

    class Release(val number: Int, val apkUrl: String, val size: Long) {
        val versionName get() = "2.0.$number"
        val versionCode get() = number + 100L
    }

    fun versionName(ctx: Context): String = try {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "?"
    } catch (_: Exception) { "?" }

    fun versionCode(ctx: Context): Long = try {
        val p = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else @Suppress("DEPRECATION") p.versionCode.toLong()
    } catch (_: Exception) { 0L }

    /** Dernière version Android publiée (null si GitHub est injoignable). */
    fun latest(): Release? {
        val c = URL(RELEASES).openConnection() as HttpURLConnection
        c.connectTimeout = 10000; c.readTimeout = 15000
        c.setRequestProperty("Accept", "application/vnd.github+json")
        c.setRequestProperty("User-Agent", "NOD-Android")
        if (c.responseCode !in 200..299) return null
        val arr = JSONArray(c.inputStream.use { it.readBytes().toString(Charsets.UTF_8) })
        var best: Release? = null
        for (i in 0 until arr.length()) {
            val r = arr.optJSONObject(i) ?: continue
            if (r.optBoolean("draft") || r.optBoolean("prerelease")) continue
            val n = r.optString("tag_name").removePrefix("apk-").toIntOrNull() ?: continue
            if (!r.optString("tag_name").startsWith("apk-")) continue
            val assets = r.optJSONArray("assets") ?: continue
            for (j in 0 until assets.length()) {
                val a = assets.optJSONObject(j) ?: continue
                if (!a.optString("name").endsWith(".apk")) continue
                if (best == null || n > best.number) best = Release(n, a.optString("browser_download_url"), a.optLong("size"))
                break
            }
        }
        return best
    }

    /** Vérification automatique au démarrage (au plus toutes les 6 h) : propose la mise à jour s'il y en a une. */
    fun autoCheck(act: AppCompatActivity) {
        val p = act.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (now - p.getLong("last", 0L) < CHECK_EVERY_MS) return
        p.edit().putLong("last", now).apply()
        thread {
            val r = try { latest() } catch (_: Throwable) { null } ?: return@thread
            if (r.versionCode <= versionCode(act)) return@thread
            act.runOnUiThread { if (!act.isFinishing) offer(act, r) }
        }
    }

    /** Bouton « Vérifier les mises à jour » des paramètres. */
    fun checkNow(act: AppCompatActivity) {
        Toast.makeText(act, "Recherche d'une nouvelle version…", Toast.LENGTH_SHORT).show()
        thread {
            val r = try { latest() } catch (_: Throwable) { null }
            act.runOnUiThread {
                when {
                    r == null -> Toast.makeText(act, "Impossible de joindre le serveur des mises à jour. Réessaie plus tard.", Toast.LENGTH_LONG).show()
                    r.versionCode <= versionCode(act) ->
                        MaterialAlertDialogBuilder(act)
                            .setTitle("NOD est à jour")
                            .setMessage("Tu as la dernière version : ${versionName(act)}.")
                            .setPositiveButton("OK", null).show()
                    else -> offer(act, r)
                }
            }
        }
    }

    private fun offer(act: AppCompatActivity, r: Release) {
        val mb = if (r.size > 0) " (${r.size / 1_000_000} Mo)" else ""
        MaterialAlertDialogBuilder(act)
            .setTitle("Nouvelle version de NOD")
            .setMessage("Version installée : ${versionName(act)}\nNouvelle version : ${r.versionName}$mb\n\nLa mettre à jour maintenant ?")
            .setPositiveButton("Mettre à jour") { _, _ -> download(act, r) }
            .setNegativeButton("Plus tard", null)
            .show()
    }

    private fun download(act: AppCompatActivity, r: Release) {
        val bar = ProgressBar(act, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100; isIndeterminate = r.size <= 0 }
        val pad = (act.resources.displayMetrics.density * 24).toInt()
        val box = android.widget.FrameLayout(act).apply { setPadding(pad, pad / 2, pad, 0); addView(bar) }
        var cancelled = false
        val dlg = MaterialAlertDialogBuilder(act)
            .setTitle("Téléchargement de la version ${r.versionName}…")
            .setView(box)
            .setCancelable(false)
            .setNegativeButton("Annuler") { _, _ -> cancelled = true }
            .show()
        thread {
            val dir = File(act.cacheDir, "update").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            val out = File(dir, "NOD-${r.versionName}.apk")
            val ok = try {
                val c = URL(r.apkUrl).openConnection() as HttpURLConnection
                c.connectTimeout = 15000; c.readTimeout = 30000
                c.instanceFollowRedirects = true
                c.setRequestProperty("User-Agent", "NOD-Android")
                val total = if (c.contentLengthLong > 0) c.contentLengthLong else r.size
                c.inputStream.use { input ->
                    out.outputStream().use { o ->
                        val buf = ByteArray(256 * 1024)
                        var done = 0L
                        var last = -1
                        while (!cancelled) {
                            val n = input.read(buf)
                            if (n < 0) break
                            o.write(buf, 0, n)
                            done += n
                            if (total > 0) {
                                val pct = (done * 100 / total).toInt()
                                if (pct != last) { last = pct; act.runOnUiThread { bar.isIndeterminate = false; bar.progress = pct } }
                            }
                        }
                    }
                }
                !cancelled && out.length() > 1_000_000
            } catch (_: Throwable) { false }
            act.runOnUiThread {
                dlg.dismiss()
                when {
                    cancelled -> out.delete()
                    ok -> install(act, out)
                    else -> {
                        out.delete()
                        Toast.makeText(act, "Le téléchargement de la mise à jour a échoué. Réessaie.", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

    private fun install(act: AppCompatActivity, apk: File) {
        if (Build.VERSION.SDK_INT >= 26 && !act.packageManager.canRequestPackageInstalls()) {
            MaterialAlertDialogBuilder(act)
                .setTitle("Une autorisation est nécessaire")
                .setMessage("Android demande d'autoriser NOD à installer ses mises à jour.\n\nActive « Autoriser cette source », reviens dans NOD, puis touche « Installer ».")
                .setPositiveButton("Ouvrir le réglage") { _, _ ->
                    act.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.packageName)))
                    MaterialAlertDialogBuilder(act)
                        .setTitle("Mise à jour téléchargée")
                        .setMessage("Une fois l'autorisation activée, touche « Installer ».")
                        .setPositiveButton("Installer") { _, _ -> install(act, apk) }
                        .setNegativeButton("Plus tard", null)
                        .show()
                }
                .setNegativeButton("Annuler", null)
                .show()
            return
        }
        val uri = FileProvider.getUriForFile(act, act.packageName + ".files", apk)
        val i = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try { act.startActivity(i) } catch (_: Exception) {
            Toast.makeText(act, "Impossible d'ouvrir l'installateur Android.", Toast.LENGTH_LONG).show()
        }
    }
}
