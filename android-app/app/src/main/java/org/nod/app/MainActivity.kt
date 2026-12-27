package org.nod.app

import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.view.LayoutInflater
import android.view.View
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.appcompat.widget.PopupMenu
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.recyclerview.widget.SimpleItemAnimator
import com.google.android.material.bottomnavigation.BottomNavigationView
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.snackbar.Snackbar
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    private lateinit var browser: BrowserController
    private lateinit var bottomNav: BottomNavigationView
    private lateinit var pageBrowser: View
    private lateinit var pageProgress: View
    private lateinit var pageDone: View
    private lateinit var progressAdapter: ProgressAdapter
    private lateinit var doneAdapter: DoneAdapter
    private lateinit var emptyProgress: View
    private lateinit var emptyDone: View
    private lateinit var wifiBanner: View

    private val knownDone = HashSet<String>()
    private var listsReady = false
    private val storeListener: () -> Unit = { refreshLists() }
    private val poller = object : Runnable {
        override fun run() {
            if (pageBrowser.visibility == View.VISIBLE) browser.inspect(null)
            App.main.postDelayed(this, 1500)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        NodTheme.apply(this)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        bottomNav = findViewById(R.id.bottomNav)
        pageBrowser = findViewById(R.id.pageBrowser)
        pageProgress = findViewById(R.id.pageProgress)
        pageDone = findViewById(R.id.pageDone)
        emptyProgress = findViewById(R.id.emptyProgress)
        emptyDone = findViewById(R.id.emptyDone)
        wifiBanner = findViewById(R.id.wifiBanner)

        browser = BrowserController(this)
        browser.setup()

        findViewById<ImageButton>(R.id.btnMenu).setOnClickListener { v -> browserMenu(v) }
        findViewById<View>(R.id.btnHowTo2).setOnClickListener { showHowTo() }
        findViewById<ImageButton>(R.id.btnProgressMenu).setOnClickListener { v -> progressMenu(v) }
        findViewById<ImageButton>(R.id.btnDoneMenu).setOnClickListener { v -> doneMenu(v) }
        wifiBanner.setOnClickListener { settingsDialog() }

        progressAdapter = ProgressAdapter(
            onCancel = { item ->
                DownloadService.cancel(this, item.id)
                DownloadStore.remove(item.id)
            },
            onToggle = { item ->
                when (item.status) {
                    DlItem.STATUS_RUNNING, DlItem.STATUS_QUEUED, DlItem.STATUS_WAITING -> DownloadService.pause(this, item.id)
                    else -> retry(item)
                }
            },
        )
        doneAdapter = DoneAdapter(onOpen = { openItem(it) }, onMore = { item, v -> doneItemMenu(item, v) })
        setupRecycler(findViewById(R.id.recyclerProgress), progressAdapter)
        setupRecycler(findViewById(R.id.recyclerDone), doneAdapter)

        // toucher « Onglet » quand on y est déjà : ouvre / ferme le volet des onglets
        bottomNav.setOnItemReselectedListener { mi -> if (mi.itemId == R.id.nav_browser) browser.toggleTabs() }
        bottomNav.setOnItemSelectedListener { mi ->
            showPage(
                when (mi.itemId) {
                    R.id.nav_progress -> "progress"
                    R.id.nav_done -> "done"
                    else -> "browser"
                }
            )
            true
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    pageBrowser.visibility == View.VISIBLE && browser.isDrawerOpen() -> browser.closeDrawer()
                    pageBrowser.visibility != View.VISIBLE -> bottomNav.selectedItemId = R.id.nav_browser
                    browser.canGoBack() -> browser.goBack()
                    !browser.isHome() -> browser.goHome()
                    else -> { isEnabled = false; onBackPressedDispatcher.onBackPressed() }
                }
            }
        })

        if (savedInstanceState == null) handleIntent(intent)
        Updater.autoCheck(this)
    }

    /**
     * Réessayer : si la vidéo venait d'une capture (lien temporaire), on refait une capture
     * neuve depuis la page d'origine avant de relancer le téléchargement.
     */
    private fun retry(item: DlItem) {
        val captured = item.status == DlItem.STATUS_ERROR && item.mode != "file" && item.referer.isNotBlank() && item.url != item.referer
        if (!captured) {
            DownloadStore.update(item.id) { it.status = DlItem.STATUS_QUEUED; it.error = ""; it.stage = "" }
            DownloadService.start(this, item.id)
            return
        }
        DownloadStore.update(item.id, persist = false) { it.status = DlItem.STATUS_QUEUED; it.error = ""; it.stage = "Nouvelle capture de la vidéo…" }
        thread {
            Probe.invalidateAll()
            val f = try { NoLogin.resolve(application, item.referer) } catch (_: Throwable) { null }
            val oldBase = item.url.substringBefore('?')
            val oldHls = item.url.contains(".m3u8")
            val pick = f?.urls?.let { list ->
                list.firstOrNull { u -> u.substringBefore('?') == oldBase }
                    ?: list.firstOrNull { u -> u.contains(".m3u8") == oldHls }
                    ?: list.firstOrNull()
            }
            runOnUiThread {
                DownloadStore.update(item.id) {
                    if (pick != null) {
                        it.url = pick
                        it.cookies = (it.cookies + "\n" + CookieJar.collect(pick, item.referer)).trim()
                    }
                    it.stage = if (pick != null) "" else "Capture impossible : nouvel essai avec l'ancien lien"
                }
                DownloadService.start(this, item.id)
            }
        }
    }

    private fun setupRecycler(rv: RecyclerView, a: RecyclerView.Adapter<*>) {
        rv.layoutManager = LinearLayoutManager(this)
        rv.adapter = a
        (rv.itemAnimator as? SimpleItemAnimator)?.supportsChangeAnimations = false
    }

    override fun onStart() {
        super.onStart()
        DownloadStore.addListener(storeListener)
        refreshLists()
        App.main.post(poller)
    }

    override fun onStop() {
        // garde la connexion aux sites (X…) pour les partages depuis d'autres applis
        try { android.webkit.CookieManager.getInstance().flush() } catch (_: Throwable) {}
        App.main.removeCallbacks(poller)
        DownloadStore.removeListener(storeListener)
        browser.saveTabs()
        super.onStop()
    }

    override fun onDestroy() {
        if (!isChangingConfigurations) browser.saveTabs()
        super.onDestroy()
    }

    private var lastClip = ""

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || !Settings.clipboardDetect) return
        // Android ne laisse lire le presse-papiers qu'une fois l'appli au premier plan
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = try { cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString() } catch (_: Exception) { null }
        val url = Links.extract(text)?.let { Links.clean(it) } ?: return
        val prefs = getSharedPreferences("ui", 0)
        if (url == lastClip || url == prefs.getString("last_clip", "")) return
        lastClip = url
        prefs.edit().putString("last_clip", url).apply()
        val host = Uri.parse(url).host?.removePrefix("www.") ?: "lien"
        val sb = Snackbar.make(findViewById(R.id.content), "Lien copié ($host) : le télécharger ?", Snackbar.LENGTH_LONG)
        sb.setAction("TÉLÉCHARGER") { openFormatSheet(url, "", "", CookieJar.collect(url), "", emptyList()) }
        sb.anchorView = bottomNav
        sb.show()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        intent.getStringExtra(EXTRA_TAB)?.let { selectTab(it) }
        intent.getStringExtra(EXTRA_OPEN_URL)?.let { u -> selectTab("browser"); browser.open(u) }
        if (intent.action == Intent.ACTION_SEND) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: return
            if (DownloadService.enqueueXShare(this, text)) {
                selectTab("progress")
                enqueued()
                return
            }
            val url = Links.extract(text)?.let { Links.clean(it) } ?: return
            selectTab("browser")
            openFormatSheet(url, "", "", CookieJar.collect(url), "", emptyList())
        }
    }

    private fun selectTab(name: String) {
        bottomNav.selectedItemId = when (name) {
            "progress" -> R.id.nav_progress
            "done" -> R.id.nav_done
            else -> R.id.nav_browser
        }
    }

    private fun showPage(name: String) {
        pageBrowser.visibility = if (name == "browser") View.VISIBLE else View.GONE
        pageProgress.visibility = if (name == "progress") View.VISIBLE else View.GONE
        pageDone.visibility = if (name == "done") View.VISIBLE else View.GONE
    }

    // ---------------- Listes ----------------

    private fun refreshLists() {
        val all = DownloadStore.all()
        val active = all.filter { it.status != DlItem.STATUS_DONE && it.status != DlItem.STATUS_CANCELED }
        val done = all.filter { it.status == DlItem.STATUS_DONE }
        progressAdapter.submit(active)
        doneAdapter.submit(done)
        emptyProgress.visibility = if (active.isEmpty()) View.VISIBLE else View.GONE
        emptyDone.visibility = if (done.isEmpty()) View.VISIBLE else View.GONE
        wifiBanner.visibility = if (active.any { it.status == DlItem.STATUS_WAITING }) View.VISIBLE else View.GONE

        val badge = bottomNav.getOrCreateBadge(R.id.nav_progress)
        val running = all.count { it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED || it.status == DlItem.STATUS_WAITING }
        badge.isVisible = running > 0
        badge.number = running

        if (listsReady) {
            done.filter { it.id !in knownDone }.forEach { item -> showDoneSnack(item) }
        }
        knownDone.clear(); done.forEach { knownDone.add(it.id) }
        listsReady = true
    }

    private fun showDoneSnack(item: DlItem) {
        val sb = Snackbar.make(findViewById(R.id.content), item.title + "\nTéléchargement terminé", Snackbar.LENGTH_LONG)
        sb.setAction("JOUER MAINTENANT") { openItem(item) }
        sb.anchorView = bottomNav
        sb.show()
    }

    // ---------------- Fenêtre des formats ----------------

    fun openFormatSheet(target: String, referer: String, ua: String, cookies: String, titleHint: String, streams: List<String>) {
        FormatSheet(this).show(target, referer, ua, cookies, titleHint, streams, onEnqueue = { enqueued() })
    }

    private fun enqueued() {
        val sb = Snackbar.make(findViewById(R.id.content), "Téléchargement lancé", Snackbar.LENGTH_SHORT)
        sb.setAction("VOIR") { selectTab("progress") }
        sb.anchorView = bottomNav
        sb.show()
    }

    // ---------------- Menus ----------------

    private fun browserMenu(anchor: View) {
        val m = PopupMenu(this, anchor)
        m.menu.add(0, 1, 0, "Recharger")
        m.menu.add(0, 2, 1, "Page suivante")
        m.menu.add(0, 3, 2, "Nouvel onglet")
        m.menu.add(0, 4, 3, "Coller un lien et télécharger")
        m.menu.add(0, 5, 4, "Paramètres")
        m.menu.add(0, 6, 5, "Comment télécharger")
        m.menu.add(0, 7, 3, "Extensions")
        m.menu.add(0, 8, 1, "Fichiers de la page (GIF, images, documents)")
        m.setOnMenuItemClickListener { mi ->
            when (mi.itemId) {
                1 -> browser.reload()
                2 -> browser.forward()
                3 -> browser.newTab(null)
                4 -> pasteAndDownload()
                5 -> settingsDialog()
                6 -> showHowTo()
                7 -> browser.showExtensions()
                8 -> browser.showPageFiles()
            }
            true
        }
        m.show()
    }

    private fun progressMenu(anchor: View) {
        val m = PopupMenu(this, anchor)
        m.menu.add(0, 1, 0, "Tout mettre en pause")
        m.menu.add(0, 2, 1, "Tout reprendre")
        m.menu.add(0, 3, 2, "Retirer les échecs")
        m.menu.add(0, 4, 3, "Paramètres")
        m.setOnMenuItemClickListener { mi ->
            val all = DownloadStore.all()
            when (mi.itemId) {
                1 -> all.filter { it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED || it.status == DlItem.STATUS_WAITING }
                    .forEach { DownloadService.pause(this, it.id) }
                2 -> all.filter { it.status == DlItem.STATUS_PAUSED || it.status == DlItem.STATUS_ERROR }.forEach { item ->
                    DownloadStore.update(item.id) { it.status = DlItem.STATUS_QUEUED; it.error = "" }
                    DownloadService.start(this, item.id)
                }
                3 -> all.filter { it.status == DlItem.STATUS_ERROR || it.status == DlItem.STATUS_CANCELED }.forEach { DownloadStore.remove(it.id) }
                4 -> settingsDialog()
            }
            true
        }
        m.show()
    }

    private fun doneMenu(anchor: View) {
        val m = PopupMenu(this, anchor)
        m.menu.add(0, 1, 0, "Ouvrir le dossier NOD")
        m.menu.add(0, 2, 1, "Vider la liste (garde les fichiers)")
        m.setOnMenuItemClickListener { mi ->
            when (mi.itemId) {
                1 -> try {
                    startActivity(Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (_: Exception) { toast("Ouvre Mes fichiers > Téléchargements > NOD") }
                2 -> DownloadStore.all().filter { it.status == DlItem.STATUS_DONE }.forEach { DownloadStore.remove(it.id) }
            }
            true
        }
        m.show()
    }

    private fun doneItemMenu(item: DlItem, anchor: View) {
        val m = PopupMenu(this, anchor)
        m.menu.add(0, 1, 0, "Lire / ouvrir")
        m.menu.add(0, 2, 1, "Partager")
        m.menu.add(0, 3, 2, "Renommer")
        m.menu.add(0, 4, 3, "Supprimer")
        m.setOnMenuItemClickListener { mi ->
            when (mi.itemId) {
                1 -> openItem(item)
                2 -> shareItem(item)
                3 -> renameItem(item)
                4 -> deleteItem(item)
            }
            true
        }
        m.show()
    }

    private fun pasteAndDownload() {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()?.trim()
        val url = Links.extract(text)?.let { Links.clean(it) }
        if (url == null) { toast("Copie d'abord un lien, puis réessaie"); return }
        openFormatSheet(url, "", "", CookieJar.collect(url), "", emptyList())
    }

    // ---------------- Fichiers terminés ----------------

    private fun openItem(item: DlItem) {
        val uri = item.uris.firstOrNull()?.let { Uri.parse(it) } ?: run { toast("Fichier introuvable"); return }
        val mime = item.mimes.firstOrNull() ?: contentResolver.getType(uri) ?: "*/*"
        try {
            startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        } catch (_: Exception) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            } catch (_: Exception) { toast("Aucune appli pour ouvrir ce fichier") }
        }
    }

    private fun shareItem(item: DlItem) {
        if (item.uris.isEmpty()) return
        val uris = ArrayList(item.uris.map { Uri.parse(it) })
        val i = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0]).setType(item.mimes.firstOrNull() ?: "*/*")
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris).setType("*/*")
        }
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        startActivity(Intent.createChooser(i, "Partager"))
    }

    private fun renameItem(item: DlItem) {
        val uri = item.uris.firstOrNull()?.let { Uri.parse(it) } ?: return
        val input = EditText(this).apply { setText(item.title); setSelectAllOnFocus(true) }
        val box = LinearLayout(this).apply { setPadding(48, 16, 48, 0); addView(input) }
        MaterialAlertDialogBuilder(this)
            .setTitle("Renommer")
            .setView(box)
            .setPositiveButton("OK") { _, _ ->
                val name = input.text.toString().trim().replace(Regex("[\\\\/:*?\"<>|]"), " ")
                if (name.isBlank()) return@setPositiveButton
                val ext = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(item.mimes.firstOrNull() ?: "") ?: "mp4"
                try {
                    val cv = ContentValues().apply { put(MediaStore.MediaColumns.DISPLAY_NAME, "$name.$ext") }
                    contentResolver.update(uri, cv, null, null)
                } catch (_: Exception) { }
                DownloadStore.update(item.id) { it.title = name }
            }
            .setNegativeButton("Annuler", null)
            .show()
    }

    private fun deleteItem(item: DlItem) {
        MaterialAlertDialogBuilder(this)
            .setTitle("Supprimer ?")
            .setMessage("Supprimer aussi le fichier du téléphone, ou seulement le retirer de la liste ?")
            .setNeutralButton("Liste seulement") { _, _ -> DownloadStore.remove(item.id) }
            .setPositiveButton("Supprimer le fichier") { _, _ ->
                var failed = false
                for (u in item.uris) {
                    try { contentResolver.delete(Uri.parse(u), null, null) } catch (_: Exception) { failed = true }
                }
                DownloadStore.remove(item.id)
                if (failed) toast("Retiré de la liste. Supprime le fichier depuis Mes fichiers > Téléchargements > NOD.")
            }
            .setNegativeButton("Annuler", null)
            .show()
    }

    // ---------------- Paramètres & aide ----------------

    private fun settingsDialog() {
        val pad = (resources.displayMetrics.density * 20).toInt()
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad / 2, pad, 0) }
        fun sw(label: String, value: Boolean, set: (Boolean) -> Unit) {
            val s = MaterialSwitch(this)
            s.text = label
            s.isChecked = value
            s.setOnCheckedChangeListener { _, b -> set(b) }
            box.addView(s)
        }
        fun title(t: String) {
            val v = TextView(this)
            v.text = t
            v.setPadding(0, pad, 0, 4)
            v.setTextColor(this.nc(R.attr.nodMuted))
            box.addView(v)
        }
        var pendingEngine: String? = null
        title("Navigateur intégré")
        val rgEngine = RadioGroup(this)
        listOf("chrome" to "Chrome (moteur du téléphone, plus léger)", "firefox" to "Firefox (avec extensions)").forEachIndexed { i, (k, label) ->
            val rb = RadioButton(this); rb.id = 2000 + i; rb.text = label; rgEngine.addView(rb)
            if (Settings.engine == k) rgEngine.check(rb.id)
        }
        rgEngine.setOnCheckedChangeListener { _, id -> pendingEngine = if (id == 2001) "firefox" else "chrome" }
        box.addView(rgEngine)

        title("Moteur de recherche")
        val rgSearch = RadioGroup(this)
        Settings.searchEngines.forEachIndexed { i, (k, label) ->
            val rb = RadioButton(this); rb.id = 3000 + i; rb.text = label; rgSearch.addView(rb)
            if (Settings.search == k) rgSearch.check(rb.id)
        }
        rgSearch.setOnCheckedChangeListener { _, id -> Settings.search = Settings.searchEngines[id - 3000].first }
        box.addView(rgSearch)

        title("Téléchargements")
        sw("Bloqueur de publicités", Settings.adblock) { Settings.adblock = it }
        sw("Téléchargement accéléré (16 connexions)", Settings.turbo) { Settings.turbo = it }
        sw("Télécharger en Wi-Fi uniquement", Settings.wifiOnly) { Settings.wifiOnly = it }
        sw("Téléchargement direct pour les autres sites (toujours actif pour X)", Settings.shareDirect) { Settings.shareDirect = it }
        sw("Proposer de télécharger un lien copié", Settings.clipboardDetect) { Settings.clipboardDetect = it }

        val themeTitle = TextView(this)
        themeTitle.text = "Thème"
        themeTitle.setPadding(0, pad, 0, 4)
        themeTitle.setTextColor(this.nc(R.attr.nodMuted))
        box.addView(themeTitle)
        val rg = RadioGroup(this)
        val modes = listOf(
            NodTheme.SYSTEM to "Comme le téléphone (Clair ou Noir)",
            NodTheme.LIGHT to "Clair",
            NodTheme.DARK to "Noir",
            NodTheme.BLUE to "Bleu NOD",
        )
        modes.forEachIndexed { i, (mode, label) ->
            val rb = RadioButton(this)
            rb.id = 1000 + i
            rb.text = label
            rg.addView(rb)
            if (Settings.themeMode == mode) rg.check(rb.id)
        }
        rg.setOnCheckedChangeListener { _, checkedId ->
            val mode = modes[checkedId - 1000].first
            val before = Settings.themeMode
            Settings.themeMode = mode
            val night = NodTheme.nightMode(mode)
            if (AppCompatDelegate.getDefaultNightMode() != night) AppCompatDelegate.setDefaultNightMode(night)
            else if (before == NodTheme.BLUE || mode == NodTheme.BLUE) recreate()
        }
        box.addView(rg)

        title("Application")
        val ver = TextView(this)
        ver.text = "Version installée : NOD " + Updater.versionName(this)
        ver.textSize = 16f
        box.addView(ver)
        val upd = com.google.android.material.button.MaterialButton(this)
        upd.text = "Vérifier les mises à jour"
        upd.setOnClickListener { Updater.checkNow(this) }
        box.addView(upd)

        val engine = TextView(this)
        engine.text = Engine.status
        engine.setPadding(0, pad, 0, 0)
        engine.setTextColor(this.nc(R.attr.nodMuted))
        box.addView(engine)

        val scroll = android.widget.ScrollView(this)
        scroll.addView(box)
        MaterialAlertDialogBuilder(this)
            .setTitle("Paramètres")
            .setView(scroll)
            .setOnDismissListener {
                val e = pendingEngine
                if (e != null && e != Settings.engine) {
                    Settings.engine = e
                    toast(if (e == "firefox") "Passage au moteur Firefox…" else "Passage au moteur Chrome…")
                    browser.destroyAll()
                    recreate()
                }
            }
            .setPositiveButton("Fermer", null)
            .setNeutralButton("Mettre à jour le moteur") { _, _ ->
                toast("Mise à jour du moteur…")
                thread {
                    val msg = try { Engine.autoUpdate(application, force = true) } catch (e: Throwable) { e.message ?: "Erreur" }
                    runOnUiThread { toast(msg) }
                }
            }
            .show()
    }

    fun showHowTo() {
        MaterialAlertDialogBuilder(this)
            .setTitle("Comment télécharger")
            .setMessage(
                "1. Dans Onglet, ouvre le site et la vidéo voulue.\n\n" +
                    "2. Lance la lecture (et laisse passer la pub s'il y en a une).\n\n" +
                    "3. La bulle devient rouge : touche-la.\n\n" +
                    "4. Choisis la qualité, puis Télécharger.\n\n" +
                    "5. Suis l'avancement dans Progression ; le fichier arrive dans Terminé (et dans Téléchargements/NOD).\n\n" +
                    "Astuces : la bulle se déplace en la faisant glisser. Depuis une autre appli, Partager → NOD marche aussi."
            )
            .setPositiveButton("OK", null)
            .show()
    }

    fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    companion object {
        const val EXTRA_TAB = "tab"
        const val EXTRA_OPEN_URL = "open_url"
    }
}
