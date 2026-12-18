package org.opendm.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.net.Uri
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.floatingactionbutton.FloatingActionButton
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import org.mozilla.geckoview.WebExtensionController
import java.io.ByteArrayInputStream

/** Navigateur à onglets avec page d'accueil, bloqueur de pubs et détection des vidéos. */
class BrowserController(private val act: MainActivity) : EngineTab.Host {

    private val tabs = mutableListOf<EngineTab>()
    private var current = 0
    private val prefs = act.getSharedPreferences("browser", 0)

    private val tabCount: TextView = act.findViewById(R.id.tabCount)
    private val address: EditText = act.findViewById(R.id.addressInput)
    private val clearUrl: ImageButton = act.findViewById(R.id.btnClearUrl)
    private val adblockBtn: ImageButton = act.findViewById(R.id.btnAdblock)
    private val progress: ProgressBar = act.findViewById(R.id.webProgress)
    private val webHolder: FrameLayout = act.findViewById(R.id.webHolder)
    private val swipe: androidx.swiperefreshlayout.widget.SwipeRefreshLayout = act.findViewById(R.id.swipeRefresh)
    private val homeView: ScrollView = act.findViewById(R.id.homeView)
    private val homeSearch: EditText = act.findViewById(R.id.homeSearch)
    private val shortcutsRow: LinearLayout = act.findViewById(R.id.shortcutsRow)
    private val recentTitle: TextView = act.findViewById(R.id.recentTitle)
    private val recentGrid: GridLayout = act.findViewById(R.id.recentGrid)
    val fab: FloatingActionButton = act.findViewById(R.id.fabGrab)

    private var wasCaptured = false

    val tab: EngineTab get() = tabs[current]

    private fun makeTab(): EngineTab = if (Settings.engine == "firefox") GeckoTab(act, this) else WebTab(act, this)

    fun setup() {
        tabCount.setOnClickListener { showTabs() }
        setupDrawer()
        act.findViewById<ImageButton>(R.id.btnHome).setOnClickListener { goHome() }
        // bouton à droite de l'adresse : → pendant la saisie, ✕ pendant le chargement, ↻ une fois chargé
        clearUrl.setOnClickListener {
            when {
                address.hasFocus() -> open(address.text.toString())
                !tab.home && tab.loading -> { tab.stop(); tab.loading = false; progress.visibility = View.INVISIBLE; updateUrlButton() }
                else -> reload()
            }
        }
        address.setOnFocusChangeListener { _, _ -> updateUrlButton() }
        // tirer la page vers le bas pour rafraîchir
        swipe.setColorSchemeColors(act.nc(R.attr.nodAccent))
        swipe.setProgressBackgroundColorSchemeColor(act.nc(R.attr.nodSurface))
        swipe.setOnChildScrollUpCallback { _, _ -> destroyed || tab.home || !tab.atTop() }
        swipe.setOnRefreshListener {
            reload()
            App.main.postDelayed({ swipe.isRefreshing = false }, 1200)
        }
        address.setOnEditorActionListener { _, id, _ ->
            if (id == EditorInfo.IME_ACTION_GO || id == EditorInfo.IME_ACTION_DONE) { open(address.text.toString()); true } else false
        }
        homeSearch.setOnEditorActionListener { _, id, _ ->
            if (id == EditorInfo.IME_ACTION_GO || id == EditorInfo.IME_ACTION_DONE) { open(homeSearch.text.toString()); true } else false
        }
        act.findViewById<ImageButton>(R.id.btnHomeGo).setOnClickListener { open(homeSearch.text.toString()) }
        act.findViewById<MaterialButton>(R.id.btnHowTo).setOnClickListener { act.showHowTo() }
        adblockBtn.setOnClickListener {
            Settings.adblock = !Settings.adblock
            refreshAdblockIcon()
            act.toast(if (Settings.adblock) "Bloqueur de pubs activé" else "Bloqueur de pubs désactivé")
            tabs.forEach { t -> t.applyConfig() }
            if (!tab.home) tab.reload()
        }
        refreshAdblockIcon()
        fab.setOnClickListener { grab() }
        setupDraggableFab()
        buildShortcuts()
        restoreTabs()
    }

    private fun refreshAdblockIcon() {
        adblockBtn.imageTintList = ColorStateList.valueOf(
            if (Settings.adblock) ContextCompat.getColor(act, R.color.fabHot) else act.nc(R.attr.nodMuted)
        )
    }

    // ---------------- Onglets ----------------

    private fun restoreTabs() {
        val arr = try { JSONArray(prefs.getString("tabs", "[]")) } catch (_: Exception) { JSONArray() }
        for (i in 0 until arr.length()) {
            val t = makeTab()
            tabs.add(t)
            val u = arr.optString(i)
            if (u.isNotBlank()) { t.home = false; t.load(u) }
        }
        if (tabs.isEmpty()) tabs.add(makeTab())
        current = prefs.getInt("current", 0).coerceIn(0, tabs.size - 1)
        showCurrent()
    }

    fun saveTabs() {
        if (destroyed) return
        val arr = JSONArray()
        tabs.forEach { t -> arr.put(if (t.home) "" else (t.url ?: "")) }
        prefs.edit().putString("tabs", arr.toString()).putInt("current", current).apply()
    }

    private fun showCurrent() {
        webHolder.removeAllViews()
        val t = tab
        (t.view.parent as? ViewGroup)?.removeView(t.view)
        webHolder.addView(t.view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        homeView.visibility = if (t.home) View.VISIBLE else View.GONE
        if (t.home) buildRecent()
        address.setText(if (t.home) "" else (t.url ?: ""))
        tabCount.text = tabs.size.toString()
        progress.visibility = View.INVISIBLE
        updateFab()
        updateUrlButton()
        saveTabs()
    }

    fun updateUrlButton() {
        if (destroyed) return
        val t = tab
        when {
            address.hasFocus() -> { clearUrl.visibility = View.VISIBLE; clearUrl.setImageResource(R.drawable.ic_arrow_forward); clearUrl.contentDescription = "Aller" }
            t.home -> clearUrl.visibility = View.GONE
            t.loading -> { clearUrl.visibility = View.VISIBLE; clearUrl.setImageResource(R.drawable.ic_close); clearUrl.contentDescription = "Arrêter le chargement" }
            else -> { clearUrl.visibility = View.VISIBLE; clearUrl.setImageResource(R.drawable.ic_refresh); clearUrl.contentDescription = "Recharger" }
        }
    }

    fun newTab(url: String?, background: Boolean = false) {
        val t = makeTab()
        if (background) {
            tabs.add(t)
            if (!url.isNullOrBlank()) { t.home = false; t.load(url) }
            tabCount.text = tabs.size.toString()
            saveTabs()
            act.toast("Ouvert dans un nouvel onglet")
            return
        }
        tabs.add(t)
        current = tabs.size - 1
        if (!url.isNullOrBlank()) { t.home = false; t.load(url) }
        showCurrent()
    }

    private fun closeTab(i: Int) {
        val t = tabs.removeAt(i)
        t.destroy()
        if (tabs.isEmpty()) tabs.add(makeTab())
        if (current >= tabs.size) current = tabs.size - 1
        else if (i < current) current--
        showCurrent()
    }

    // ---------------- Volet des onglets (coulisse depuis la gauche) ----------------

    private val drawer: androidx.drawerlayout.widget.DrawerLayout = act.findViewById(R.id.pageBrowser)
    private val drawerList: LinearLayout = act.findViewById(R.id.drawerTabsList)
    private var drawerReady = false

    private fun setupDrawer() {
        drawerReady = true
        drawer.setScrimColor(0x99000000.toInt())
        act.findViewById<MaterialButton>(R.id.btnDrawerNewTab).setOnClickListener { newTab(null); closeDrawer() }
        act.findViewById<MaterialButton>(R.id.btnDrawerBack).setOnClickListener { if (canGoBack()) goBack(); closeDrawer() }
        act.findViewById<MaterialButton>(R.id.btnDrawerForward).setOnClickListener { forward(); closeDrawer() }
        act.findViewById<MaterialButton>(R.id.btnDrawerCloseOthers).setOnClickListener {
            val keep = tab
            tabs.filter { t -> t !== keep }.forEach { t -> t.destroy() }
            tabs.clear(); tabs.add(keep); current = 0
            showCurrent(); fillDrawer()
        }
        drawer.addDrawerListener(object : androidx.drawerlayout.widget.DrawerLayout.SimpleDrawerListener() {
            override fun onDrawerOpened(drawerView: View) { fillDrawer() }
        })
    }

    private fun fillDrawer() {
        drawerList.removeAllViews()
        tabs.forEachIndexed { i, t ->
            val row = LayoutInflater.from(act).inflate(R.layout.item_tab, drawerList, false)
            val url = if (t.home) "" else (t.url ?: "")
            row.findViewById<TextView>(R.id.tabTitle).text = if (t.home) "Accueil" else (t.title ?: url)
            row.findViewById<TextView>(R.id.tabUrl).text = if (t.home) "Nouvel onglet" else url
            val host = Uri.parse(url).host
            val icon = row.findViewById<ImageView>(R.id.tabIcon)
            if (host != null) Thumbs.load(icon, "fav:$host") { Thumbs.url(Thumbs.favicon(host)) } else icon.setImageResource(R.drawable.ic_home)
            if (i == current) row.backgroundTintList = android.content.res.ColorStateList.valueOf(act.nc(R.attr.nodPill))
            row.findViewById<TextView>(R.id.tabTitle).setTypeface(null, if (i == current) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
            row.setOnClickListener { current = i; showCurrent(); closeDrawer() }
            row.findViewById<ImageButton>(R.id.tabClose).setOnClickListener { closeTab(i); fillDrawer() }
            drawerList.addView(row)
        }
        act.findViewById<MaterialButton>(R.id.btnDrawerBack).isEnabled = canGoBack()
        act.findViewById<MaterialButton>(R.id.btnDrawerForward).isEnabled = !tab.home
    }

    private fun showTabs() {
        if (!drawerReady) setupDrawer()
        fillDrawer()
        drawer.openDrawer(androidx.core.view.GravityCompat.START)
    }

    fun toggleTabs() { if (isDrawerOpen()) closeDrawer() else showTabs() }
    fun isDrawerOpen(): Boolean = drawer.isDrawerOpen(androidx.core.view.GravityCompat.START)
    fun closeDrawer() = drawer.closeDrawer(androidx.core.view.GravityCompat.START)

    // ---------------- Navigation ----------------

    fun open(raw: String) {
        val t = raw.trim()
        if (t.isEmpty()) return
        val url = when {
            t.startsWith("http://") || t.startsWith("https://") -> t
            !t.contains(' ') && t.contains('.') -> "https://$t"
            else -> Settings.searchUrl(t)
        }
        tab.home = false
        homeView.visibility = View.GONE
        tab.load(url)
        address.setText(url)
        homeSearch.setText("")
        hideKeyboard()
        updateFab()
        updateUrlButton()
    }

    fun goHome() {
        tab.home = true
        homeView.visibility = View.VISIBLE
        address.setText("")
        buildRecent()
        updateFab()
        updateUrlButton()
        saveTabs()
    }

    fun canGoBack(): Boolean = !tab.home && tab.canGoBack()
    fun goBack() = tab.goBack()
    fun isHome(): Boolean = tab.home
    fun reload() {
        if (tab.home) return
        // nouvelle capture : on oublie les vidéos repérées et les analyses précédentes
        tab.resetPage()
        Probe.invalidateAll()
        updateFab()
        tab.reload()
    }
    fun forward() { if (!tab.home) tab.goForward() }
    private var destroyed = false
    fun destroyAll() { saveTabs(); destroyed = true; tabs.forEach { t -> t.destroy() } }

    private val shortcuts = listOf(
        "YouTube" to "https://m.youtube.com",
        "Facebook" to "https://m.facebook.com",
        "Instagram" to "https://www.instagram.com",
        "TikTok" to "https://www.tiktok.com",
        "X" to "https://x.com",
        "Vimeo" to "https://vimeo.com",
        "Dailymotion" to "https://www.dailymotion.com",
        "Reddit" to "https://www.reddit.com",
    )

    private fun siteIcon(parent: ViewGroup, name: String, url: String): View {
        val v = LayoutInflater.from(act).inflate(R.layout.item_shortcut, parent, false)
        v.findViewById<TextView>(R.id.scName).text = name
        v.findViewById<TextView>(R.id.scLetter).text = name.take(1).uppercase()
        val host = Uri.parse(url).host ?: ""
        val iv = v.findViewById<ImageView>(R.id.scIcon)
        Thumbs.load(iv, "fav:$host") { Thumbs.url(Thumbs.favicon(host)) }
        v.setOnClickListener { open(url) }
        return v
    }

    private fun buildShortcuts() {
        shortcutsRow.removeAllViews()
        shortcuts.forEach { (n, u) -> shortcutsRow.addView(siteIcon(shortcutsRow, n, u)) }
    }

    private fun recordRecent(url: String, title: String?) {
        val host = Uri.parse(url).host ?: return
        if (host.contains("google.")) return
        val arr = try { JSONArray(prefs.getString("recent", "[]")) } catch (_: Exception) { JSONArray() }
        val out = JSONArray()
        val name = host.removePrefix("www.").removePrefix("m.").substringBefore('.').replaceFirstChar { c -> c.uppercase() }
        out.put(JSONObject().put("host", host).put("name", name).put("url", "https://$host"))
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("host") != host && out.length() < 12) out.put(o)
        }
        prefs.edit().putString("recent", out.toString()).apply()
    }

    private fun buildRecent() {
        recentGrid.removeAllViews()
        val arr = try { JSONArray(prefs.getString("recent", "[]")) } catch (_: Exception) { JSONArray() }
        recentTitle.visibility = if (arr.length() == 0) View.GONE else View.VISIBLE
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val v = siteIcon(recentGrid, o.optString("name"), o.optString("url"))
            v.setOnLongClickListener {
                val keep = JSONArray()
                for (j in 0 until arr.length()) if (j != i) keep.put(arr.opt(j))
                prefs.edit().putString("recent", keep.toString()).apply()
                buildRecent(); true
            }
            val lp = GridLayout.LayoutParams(GridLayout.spec(GridLayout.UNDEFINED), GridLayout.spec(GridLayout.UNDEFINED, 1f))
            lp.width = 0
            recentGrid.addView(v, lp)
        }
    }

    // ---------------- Événements des onglets ----------------

    override fun onUrl(t: EngineTab, url: String, newPage: Boolean) {
        if (t !== tab) return
        if (!address.hasFocus() && !t.home) address.setText(url)
        updateFab()
    }

    override fun onPageFinished(t: EngineTab, url: String) {
        t.loading = false
        if (t === tab) { updateUrlButton(); swipe.isRefreshing = false }
        if (t === tab && !address.hasFocus() && !t.home) address.setText(url)
        recordRecent(url, t.title)
        if (t === tab) inspect(null)
        saveTabs()
    }

    override fun onProgress(t: EngineTab, p: Int) {
        t.loading = p in 1..99
        if (t !== tab) return
        progress.progress = p
        progress.visibility = if (p >= 100 || t.home) View.INVISIBLE else View.VISIBLE
        if (p >= 100) swipe.isRefreshing = false
        updateUrlButton()
    }

    override fun onMedia(t: EngineTab, url: String) {
        if (url.isBlank() || AdBlock.isAdMedia(url)) return
        if (t.sniffed.size < 40 && t.sniffed.add(url) && t === tab) updateFab()
    }

    override fun onContextMenu(t: EngineTab, linkUri: String?, srcUri: String?, type: Int, linkText: String?) {
        val page = t.url ?: ""
        val labels = mutableListOf<String>()
        val actions = mutableListOf<() -> Unit>()
        val cm = act.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        fun add(label: String, a: () -> Unit) { labels.add(label); actions.add(a) }
        fun share(u: String) {
            act.startActivity(android.content.Intent.createChooser(
                android.content.Intent(android.content.Intent.ACTION_SEND).setType("text/plain").putExtra(android.content.Intent.EXTRA_TEXT, u), "Partager le lien"))
        }
        if (!linkUri.isNullOrBlank()) {
            add("Ouvrir le lien dans un nouvel onglet") { newTab(linkUri) }
            add("Ouvrir le lien en arrière-plan") { newTab(linkUri, background = true) }
            add("Copier le lien") { cm.setPrimaryClip(android.content.ClipData.newPlainText("lien", linkUri)); act.toast("Lien copié") }
            if (!linkText.isNullOrBlank()) add("Copier le texte du lien") { cm.setPrimaryClip(android.content.ClipData.newPlainText("texte", linkText)); act.toast("Texte copié") }
            if (Files.isPlainFile(linkUri)) add("Télécharger le fichier (" + Files.kind(linkUri) + ")") { downloadFile(linkUri, page, t.userAgent()) }
            else add("Télécharger la cible du lien") {
                t.cookies(listOf(page, linkUri)) { ck -> act.openFormatSheet(linkUri, page, t.userAgent(), ck, linkText ?: "", emptyList()) }
            }
            add("Partager le lien") { share(linkUri) }
        }
        if (!srcUri.isNullOrBlank()) {
            when (type) {
                1 -> {
                    add("Ouvrir l'image dans un nouvel onglet") { newTab(srcUri) }
                    add(if (Files.kind(srcUri) == "GIF") "Télécharger le GIF" else "Télécharger l'image") { downloadFile(srcUri, page, t.userAgent()) }
                    add("Copier l'adresse de l'image") { cm.setPrimaryClip(android.content.ClipData.newPlainText("image", srcUri)); act.toast("Adresse copiée") }
                }
                2, 3 -> add(if (type == 2) "Télécharger la vidéo" else "Télécharger l'audio") {
                    t.cookies(listOf(page, srcUri)) { ck -> act.openFormatSheet(srcUri, page, t.userAgent(), ck, t.title ?: "", emptyList()) }
                }
            }
        }
        if (labels.isEmpty()) return
        com.google.android.material.dialog.MaterialAlertDialogBuilder(act)
            .setTitle(linkUri ?: srcUri)
            .setItems(labels.toTypedArray()) { _, which -> actions[which]() }
            .show()
    }

    /** Téléchargement simple d'un fichier (GIF, image, PDF, ZIP…) avec le gestionnaire d'Android. */
    private fun downloadFile(url: String, referer: String, ua: String, disposition: String? = null, mime: String? = null, quiet: Boolean = false) {
        try {
            val name = URLUtil.guessFileName(url, disposition, mime)
            val req = android.app.DownloadManager.Request(Uri.parse(url))
                .setTitle(name)
                .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS, "NOD/$name")
                .addRequestHeader("User-Agent", ua)
            if (!mime.isNullOrBlank()) req.setMimeType(mime)
            if (referer.isNotBlank()) req.addRequestHeader("Referer", referer)
            CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
            (act.getSystemService(Context.DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(req)
            if (!quiet) act.toast("$name : enregistré dans Téléchargements/NOD")
        } catch (e: Exception) {
            act.toast("Téléchargement impossible : " + (e.message ?: ""))
        }
    }

    private fun pageFiles(t: EngineTab): List<String> {
        val arr = t.info.optJSONArray("files") ?: return emptyList()
        val out = LinkedHashSet<String>()
        for (i in 0 until arr.length()) {
            val u = arr.optString(i)
            if (u.startsWith("http") && !AdBlock.isAd(u)) out.add(u)
        }
        // GIF d'abord, puis documents, puis images
        return out.sortedBy { u -> when (Files.kind(u)) { "GIF" -> 0; "Image" -> 2; else -> 1 } }
    }

    /** Liste les GIF, images et documents de la page, à cocher puis télécharger. */
    fun showPageFiles() {
        val t = tab
        if (t.home) { act.toast("Ouvre d'abord une page"); return }
        inspect {
            val files = pageFiles(t)
            if (files.isEmpty()) { act.toast("Aucun GIF, image ou document trouvé sur cette page"); return@inspect }
            val labels = files.map { u -> Files.kind(u) + " · " + URLUtil.guessFileName(u, null, null) }.toTypedArray()
            val checked = BooleanArray(files.size) { i -> Files.kind(files[i]) == "GIF" }
            com.google.android.material.dialog.MaterialAlertDialogBuilder(act)
                .setTitle("Fichiers de la page (" + files.size + ")")
                .setMultiChoiceItems(labels, checked) { _, i, on -> checked[i] = on }
                .setNegativeButton("Annuler", null)
                .setPositiveButton("Télécharger") { _, _ ->
                    val pick = files.filterIndexed { i, _ -> checked[i] }
                    pick.forEach { downloadFile(it, t.url ?: "", t.userAgent(), quiet = true) }
                    if (pick.isNotEmpty()) act.toast(pick.size.toString() + " fichier(s) envoyé(s) dans Téléchargements/NOD")
                }
                .show()
        }
    }

    override fun onInfo(t: EngineTab) { if (t === tab) updateFab() }

    override fun onDownload(t: EngineTab, url: String, ua: String, disposition: String?, mime: String?) {
        val name = URLUtil.guessFileName(url, disposition, mime)
        val page = t.url ?: ""
        if (!Files.isMediaDownload(name, mime)) { downloadFile(url, page, ua, disposition, mime); return }
        t.cookies(listOf(page, url)) { ck ->
            act.openFormatSheet(url, page, ua, ck, name.substringBeforeLast('.'), emptyList())
        }
    }

    // ---------------- Détection vidéo ----------------

    /** Analyse la page en cours (lecteur, sources, ID YouTube), puis met à jour la bulle. */
    fun inspect(then: (() -> Unit)?) {
        if (destroyed) return
        val t = tab
        if (t.home || t.url.isNullOrBlank()) { updateFab(); then?.invoke(); return }
        t.inspect { if (t === tab) updateFab(); then?.invoke() }
    }

    private fun pageSrcs(t: EngineTab): List<String> {
        val out = mutableListOf<String>()
        val arr = t.info.optJSONArray("srcs") ?: return out
        for (i in 0 until arr.length()) {
            val u = arr.optString(i)
            if (u.startsWith("http") && !out.contains(u)) out.add(u)
        }
        return out
    }

    private fun target(t: EngineTab): String {
        val href = t.info.optString("href").ifBlank { t.url ?: "" }
        val vid = t.info.optString("vid")
        if (vid.isNotBlank() && href.contains("youtube.com")) return "https://www.youtube.com/watch?v=$vid"
        return Links.youtube(href.substringBefore('#').ifBlank { href })
    }

    private fun streams(t: EngineTab): List<String> = (pageSrcs(t) + t.sniffed.toList()).distinct()
        .filter { u -> !u.contains("googlevideo.com") && !AdBlock.isAdMedia(u) }
        .sortedBy { u -> if (u.contains(".m3u8") || u.contains(".mpd")) 0 else 1 }

    private fun isKnownVideoPage(u: String): Boolean = Regex(
        "(youtube\\.com/(watch|shorts/|live/)|youtu\\.be/|tiktok\\.com/.+/video/|instagram\\.com/(reel|reels|p|tv)/|" +
            "(twitter|x)\\.com/.+/status/|facebook\\.com/.+/videos?/|facebook\\.com/(reel|watch)|fb\\.watch/|vimeo\\.com/\\d+|" +
            "dailymotion\\.com/video/|twitch\\.tv/videos/|reddit\\.com/r/.+/comments/|soundcloud\\.com/.+/.+|view_video|/video/|/videos/)",
        RegexOption.IGNORE_CASE
    ).containsMatchIn(u)

    fun updateFab() {
        if (destroyed) return
        val t = tab
        if (t.home) { fab.visibility = View.GONE; return }
        fab.visibility = View.VISIBLE
        val href = t.info.optString("href").ifBlank { t.url ?: "" }
        val captured = t.sniffed.isNotEmpty() || pageSrcs(t).isNotEmpty() || t.info.optString("vid").isNotBlank() ||
            t.info.optBoolean("playing") || isKnownVideoPage(href)
        fab.backgroundTintList = ColorStateList.valueOf(if (captured) ContextCompat.getColor(act, R.color.fabHot) else act.nc(R.attr.nodFabIdle))
        if (captured && !wasCaptured) {
            fab.animate().scaleX(1.2f).scaleY(1.2f).setDuration(160).withEndAction {
                fab.animate().scaleX(1f).scaleY(1f).setDuration(160).start()
            }.start()
        }
        wasCaptured = captured
        if (captured) prefetch(t)
    }

    /** Lance l'analyse des formats en arrière-plan dès qu'une vidéo est repérée. */
    private fun prefetch(t: EngineTab) {
        val target = target(t)
        if (target.isBlank() || target == t.lastPrefetch) return
        t.lastPrefetch = target
        val page = t.url ?: ""
        val st = streams(t)
        t.cookies(listOf(page, target) + st) { ck ->
            Probe.request(act.application, target, page, t.userAgent(), ck, st, t.info.optString("title").ifBlank { t.title ?: "" })
        }
    }

    private fun grab() {
        val t = tab
        if (t.home) return
        inspect {
            val page = t.url ?: ""
            val target = target(t)
            val st = streams(t)
            val title = t.info.optString("title").ifBlank { t.title ?: "" }
            val noVideo = st.isEmpty() && t.info.optString("vid").isBlank() && !t.info.optBoolean("playing") && !isKnownVideoPage(target)
            if (noVideo && pageFiles(t).isNotEmpty()) { showPageFiles(); return@inspect }
            t.cookies(listOf(page, target) + st) { ck -> act.openFormatSheet(target, page, t.userAgent(), ck, title, st) }
        }
    }


    // ---------------- Extensions (moteur Firefox) ----------------

    private val suggested = listOf(
        "uBlock Origin (bloqueur de pubs)" to "ublock-origin",
        "Dark Reader (mode sombre des sites)" to "darkreader",
        "Privacy Badger (anti-pistage)" to "privacy-badger17",
        "SponsorBlock (saute les sponsors YouTube)" to "sponsorblock",
        "I don't care about cookies" to "i-dont-care-about-cookies",
    )

    fun showExtensions() {
        if (Settings.engine != "firefox") {
            com.google.android.material.dialog.MaterialAlertDialogBuilder(act)
                .setTitle("Extensions")
                .setMessage("Les extensions fonctionnent avec le moteur Firefox.\n\nActive-le dans ⋮ → Paramètres → Navigateur → Firefox.")
                .setPositiveButton("OK", null).show()
            return
        }
        val ctl = Gecko.controller(act)
        val pad = (act.resources.displayMetrics.density * 20).toInt()
        val box = LinearLayout(act).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad / 2, pad, 0) }
        val sv = ScrollView(act).apply { addView(box) }
        val dlg = com.google.android.material.dialog.MaterialAlertDialogBuilder(act)
            .setTitle("Extensions Firefox")
            .setView(sv)
            .setPositiveButton("Fermer", null)
            .create()

        fun label(text: String, top: Int = pad) = TextView(act).apply {
            this.text = text; setPadding(0, top, 0, 6)
            setTextColor(act.nc(R.attr.nodMuted))
        }

        fun refresh() {
            box.removeAllViews()
            box.addView(label("Installées", 0))
            ctl.list().accept({ list ->
                App.main.post {
                    val mine = (list ?: emptyList()).filter { e -> e.id != "opendm@opendm.org" }
                    if (mine.isEmpty()) box.addView(TextView(act).apply { text = "Aucune extension pour l'instant"; setTextColor(act.nc(R.attr.nodText)) })
                    for (e in mine) {
                        val row = LinearLayout(act).apply { orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL }
                        val sw = com.google.android.material.materialswitch.MaterialSwitch(act).apply {
                            text = e.metaData.name ?: e.id
                            isChecked = e.metaData.enabled
                            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                            setOnCheckedChangeListener { _, on ->
                                val r = if (on) ctl.enable(e, WebExtensionController.EnableSource.USER) else ctl.disable(e, WebExtensionController.EnableSource.USER)
                                r.accept({ App.main.post { refresh() } }, { App.main.post { refresh() } })
                            }
                        }
                        val del = ImageButton(act).apply {
                            setImageResource(R.drawable.ic_close)
                            background = null
                            contentDescription = "Supprimer"
                            setOnClickListener {
                                ctl.uninstall(e).accept({ App.main.post { act.toast("Extension supprimée"); refresh() } }, { App.main.post { refresh() } })
                            }
                        }
                        row.addView(sw); row.addView(del)
                        box.addView(row)
                    }
                    box.addView(label("Ajouter en un geste"))
                    for ((name, slug) in suggested) {
                        box.addView(MaterialButton(act, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                            text = name
                            setOnClickListener {
                                act.toast("Installation de « $name »…")
                                Gecko.install(act, slug) { msg -> act.toast(msg); refresh() }
                            }
                        })
                    }
                    box.addView(label("Autre extension (lien addons.mozilla.org ou nom)"))
                    val input = EditText(act).apply { hint = "ex. https://addons.mozilla.org/…/addon/…"; setSingleLine(true) }
                    box.addView(input)
                    box.addView(MaterialButton(act).apply {
                        text = "Installer"
                        setOnClickListener {
                            Gecko.install(act, input.text.toString()) { msg -> act.toast(msg); refresh() }
                        }
                    })
                    box.addView(MaterialButton(act, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                        text = "Parcourir le catalogue des extensions"
                        setOnClickListener { dlg.dismiss(); newTab("https://addons.mozilla.org/android/") }
                    })
                }
            }, { t -> App.main.post { act.toast("Liste indisponible : " + (t?.message ?: "")) } })
        }
        refresh()
        dlg.show()
    }

    // ---------------- Bulle déplaçable ----------------

    @SuppressLint("ClickableViewAccessibility")
    private fun setupDraggableFab() {
        val p = act.getSharedPreferences("ui", 0)
        var offX = 0f; var offY = 0f; var downX = 0f; var downY = 0f; var moved = false
        val slop = act.resources.displayMetrics.density * 10
        fab.setOnTouchListener { v, e ->
            val parent = v.parent as View
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    offX = v.x - e.rawX; offY = v.y - e.rawY; downX = e.rawX; downY = e.rawY; moved = false; true
                }
                MotionEvent.ACTION_MOVE -> {
                    if (!moved && (Math.abs(e.rawX - downX) > slop || Math.abs(e.rawY - downY) > slop)) moved = true
                    if (moved) {
                        v.x = (e.rawX + offX).coerceIn(0f, (parent.width - v.width).toFloat())
                        v.y = (e.rawY + offY).coerceIn(0f, (parent.height - v.height).toFloat())
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) v.performClick() else {
                        p.edit()
                            .putFloat("fab_x", v.x / (parent.width - v.width).coerceAtLeast(1))
                            .putFloat("fab_y", v.y / (parent.height - v.height).coerceAtLeast(1)).apply()
                    }
                    true
                }
                else -> true
            }
        }
        fab.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                val parent = v.parent as View
                if (parent.width == 0 || v.width == 0) return
                v.removeOnLayoutChangeListener(this)
                val fx = p.getFloat("fab_x", -1f); val fy = p.getFloat("fab_y", -1f)
                if (fx >= 0f && fy >= 0f) {
                    v.x = fx * (parent.width - v.width)
                    v.y = fy * (parent.height - v.height)
                }
            }
        })
    }

    private fun hideKeyboard() {
        val imm = act.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        imm.hideSoftInputFromWindow(address.windowToken, 0)
        address.clearFocus(); homeSearch.clearFocus()
    }

    private fun showKeyboard(v: View) {
        val imm = act.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        imm.showSoftInput(v, 0)
    }
}
