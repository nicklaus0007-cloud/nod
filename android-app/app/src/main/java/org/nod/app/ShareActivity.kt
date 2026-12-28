package org.nod.app

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity

/**
 * Reçoit les liens partagés depuis Instagram, TikTok, X, YouTube…
 * et affiche le choix de qualité par-dessus l'appli d'origine (sans ouvrir NOD en entier).
 */
class ShareActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        NodTheme.apply(this, translucent = true)
        super.onCreate(savedInstanceState)
        val text = when (intent?.action) {
            Intent.ACTION_SEND -> {
                val clip = intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)
                listOfNotNull(
                    intent.getCharSequenceExtra(Intent.EXTRA_TEXT), clip?.text, clip?.uri,
                    intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT), intent.dataString
                ).joinToString("\n")
            }
            Intent.ACTION_VIEW -> intent.dataString
            else -> null
        }
        if (DownloadService.enqueueXShare(this, text)) {
            Toast.makeText(this, "Téléchargement lancé dans NOD", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        val raw = Links.extract(text)
        if (raw == null) {
            Toast.makeText(this, "Aucun lien trouvé dans ce partage", Toast.LENGTH_LONG).show()
            finish(); return
        }
        val url = Links.clean(raw)
        val cookies = try { CookieJar.collect(url) } catch (_: Throwable) { "" }

        if (Settings.shareDirect) {
            // téléchargement immédiat en meilleure qualité, sans choisir
            Toast.makeText(this, "NOD cherche la vidéo…", Toast.LENGTH_SHORT).show()
            val future = Probe.request(application, url, "", "", cookies, emptyList(), "")
            kotlin.concurrent.thread {
                val r = try { future.get() } catch (_: Exception) { null }
                val opt = r?.opts?.firstOrNull { o -> o.mode != "audio" }
                runOnUiThread {
                    val item = DlItem(
                        url = opt?.target ?: url, title = r?.title ?: "", mode = opt?.mode ?: "best",
                        referer = if (opt != null && opt.target != url) url else "",
                        cookies = (cookies + "\n" + CookieJar.collect(opt?.target ?: url)).trim(),
                        thumb = r?.thumb ?: "", duration = r?.duration ?: 0,
                    )
                    DownloadStore.add(item)
                    DownloadService.start(this, item.id)
                    Toast.makeText(this, "Téléchargement lancé dans NOD", Toast.LENGTH_SHORT).show()
                    finish()
                }
            }
            return
        }

        FormatSheet(this).show(
            url, "", "", cookies, "", emptyList(),
            onEnqueue = { Toast.makeText(this, "Téléchargement lancé — suivi dans NOD", Toast.LENGTH_SHORT).show() },
            onDismiss = { finish() },
        )
    }
}
