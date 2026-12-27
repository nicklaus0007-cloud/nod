package org.nod.app

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.view.LayoutInflater
import android.view.View
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import kotlin.concurrent.thread

/** Fenêtre « choisir la qualité » : utilisée dans l'appli et par-dessus les autres applis (partage). */
class FormatSheet(private val act: AppCompatActivity) {

    fun networkLabel(): String {
        val cm = act.getSystemService(ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return "Hors ligne"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "Données mobiles"
            else -> "Connecté"
        }
    }

    fun show(
        target: String, referer: String, ua: String, cookies: String, titleHint: String, streams: List<String>,
        onEnqueue: (DlItem) -> Unit, onDismiss: () -> Unit = {},
    ) {
        val dlg = BottomSheetDialog(act)
        val v = LayoutInflater.from(act).inflate(R.layout.sheet_format, null)
        v.findViewById<TextView>(R.id.netLabel).text = networkLabel()
        val thumb = v.findViewById<ImageView>(R.id.sheetThumb)
        val dur = v.findViewById<TextView>(R.id.sheetDur)
        val title = v.findViewById<TextView>(R.id.sheetTitle)
        val loading = v.findViewById<View>(R.id.sheetLoading)
        val error = v.findViewById<TextView>(R.id.sheetError)
        val grid = v.findViewById<RecyclerView>(R.id.sheetGrid)
        val dlBtn = v.findViewById<LinearLayout>(R.id.btnSheetDownload)
        val dlText = v.findViewById<TextView>(R.id.btnSheetDownloadText)
        grid.layoutManager = GridLayoutManager(act, 3)
        title.text = Titles.clean(titleHint).ifBlank { target }
        dlBtn.alpha = 0.4f

        var result: Probe.Result? = null
        var adapter: QualityAdapter? = null
        var customName = ""

        fun fill(r: Probe.Result) {
            result = r
            loading.visibility = View.GONE
            val best = Titles.best(r.title, titleHint)
            if (best.isNotBlank() && customName.isBlank()) title.text = best
            if (r.thumb.isNotBlank()) Thumbs.load(thumb, r.thumb) { Thumbs.url(r.thumb) }
            val d = fmtDuration(r.duration)
            dur.text = d
            dur.visibility = if (d.isBlank()) View.GONE else View.VISIBLE
            if (r.opts.isEmpty()) {
                error.visibility = View.VISIBLE
                error.text = (r.error ?: "Aucun format trouvé") +
                    "\n\nAstuce : lance la lecture de la vidéo (après la pub), attends quelques secondes, puis touche à nouveau la bulle." +
                    "\n\nNOD " + (try { act.packageManager.getPackageInfo(act.packageName, 0).versionName } catch (_: Exception) { null } ?: "")
                dlText.text = "Essayer quand même"
                dlBtn.alpha = 1f
                if (Links.isX(target) && error.tag == null) {
                    // publications X réservées aux comptes : connexion en un geste dans le navigateur de NOD
                    error.tag = "login"
                    val parent = error.parent as android.view.ViewGroup
                    val login = com.google.android.material.button.MaterialButton(act)
                    login.text = "Se connecter à X dans NOD"
                    login.setOnClickListener {
                        dlg.dismiss()
                        act.startActivity(
                            android.content.Intent(act, MainActivity::class.java)
                                .putExtra(MainActivity.EXTRA_OPEN_URL, "https://x.com/i/flow/login")
                                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        )
                        android.widget.Toast.makeText(act, "Connecte-toi à X, puis repartage la vidéo vers NOD.", android.widget.Toast.LENGTH_LONG).show()
                    }
                    parent.addView(login, parent.indexOfChild(error) + 1)
                }
                return
            }
            var def = r.opts.indexOfFirst { o -> o.label == "720P" }
            if (def < 0 || r.opts.first().label == "GIF") def = 0
            val a = QualityAdapter(r.opts, def) { }
            adapter = a
            grid.adapter = a
            dlBtn.alpha = 1f
        }

        val future = Probe.request(act.application, target, referer, ua, cookies, streams, titleHint)
        if (future.isDone) {
            try { fill(future.get()) } catch (_: Exception) { }
        }
        if (result == null) {
            thread {
                val r = try { future.get() } catch (e: Exception) {
                    Probe.Result(titleHint, "", 0, emptyList(), DownloadService.friendlyError(e.message ?: "Erreur"))
                }
                act.runOnUiThread { if (dlg.isShowing) fill(r) }
            }
        }

        v.findViewById<View>(R.id.btnSheetClose).setOnClickListener { dlg.dismiss() }
        v.findViewById<View>(R.id.btnSheetRename).setOnClickListener {
            val input = EditText(act).apply {
                setText(customName.ifBlank { title.text.toString() })
                setSelectAllOnFocus(true)
            }
            val box = LinearLayout(act).apply { setPadding(48, 16, 48, 0); addView(input) }
            MaterialAlertDialogBuilder(act)
                .setTitle("Renommer le fichier")
                .setView(box)
                .setPositiveButton("OK") { _, _ ->
                    customName = input.text.toString().trim()
                    if (customName.isNotBlank()) title.text = customName
                }
                .setNegativeButton("Annuler", null)
                .show()
        }
        dlBtn.setOnClickListener {
            val r = result ?: return@setOnClickListener
            val a = adapter
            val opt = if (a != null) r.opts[a.selected] else Probe.Opt("", 0, "best", target)
            // vidéo captée directement : on garde la page d'origine comme référence
            val ref = if (opt.target != target && referer.isBlank()) target else referer
            val ck = (cookies + "\n" + CookieJar.collect(opt.target, target)).trim()
            val item = DlItem(
                url = opt.target, title = customName.ifBlank { Titles.best(r.title, titleHint) }, mode = opt.mode,
                referer = ref, userAgent = ua, cookies = ck,
                thumb = r.thumb, duration = r.duration, customName = customName,
            )
            DownloadStore.add(item)
            DownloadService.start(act, item.id)
            onEnqueue(item)
            dlg.dismiss()
        }
        dlg.setOnDismissListener { onDismiss() }
        dlg.setContentView(v)
        dlg.show()
    }
}
