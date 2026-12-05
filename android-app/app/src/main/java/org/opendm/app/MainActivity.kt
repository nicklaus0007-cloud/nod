package org.opendm.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Menu
import android.view.MenuItem
import android.view.View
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
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.bottomnavigation.BottomNavigationView
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.chip.ChipGroup
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.floatingactionbutton.FloatingActionButton
import android.view.MotionEvent
import java.io.File
import com.google.android.material.materialswitch.MaterialSwitch
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    private lateinit var urlInput: EditText
    private lateinit var qualityGroup: ChipGroup
    private lateinit var switchPlaylist: MaterialSwitch
    private lateinit var infoCard: MaterialCardView
    private lateinit var infoThumb: ImageView
    private lateinit var infoTitle: TextView
    private lateinit var infoDetails: TextView
    private lateinit var engineStatus: TextView
    private lateinit var bottomNav: BottomNavigationView
    private lateinit var pageDownload: View
    private lateinit var pageBrowser: View
    private lateinit var pageList: View
    private lateinit var webView: WebView
    private lateinit var addressInput: EditText
    private lateinit var webProgress: ProgressBar
    private lateinit var fabGrab: FloatingActionButton
    private lateinit var recycler: RecyclerView
    private lateinit var emptyText: TextView
    private lateinit var adapter: DownloadAdapter

    /** médias repérés sur la page ouverte dans le navigateur */
    private val sniffed = LinkedHashSet<String>()
    private var browserStarted = false
    /** dernier résultat de l'analyse JS de la page */
    private var pageInfo: JSONObject = JSONObject()
    private var captured = false
    private var wasCaptured = false
    private val poller = object : Runnable {
        override fun run() {
            if (pageBrowser.visibility == View.VISIBLE) inspectPage(null)
            App.main.postDelayed(this, 1500)
        }
    }

    private val storeListener: () -> Unit = { refreshList() }
    private val engineListener: () -> Unit = { refreshEngine() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        setSupportActionBar(findViewById<MaterialToolbar>(R.id.toolbar))

        urlInput = findViewById(R.id.urlInput)
        qualityGroup = findViewById(R.id.qualityGroup)
        switchPlaylist = findViewById(R.id.switchPlaylist)
        infoCard = findViewById(R.id.infoCard)
        infoThumb = findViewById(R.id.infoThumb)
        infoTitle = findViewById(R.id.infoTitle)
        infoDetails = findViewById(R.id.infoDetails)
        engineStatus = findViewById(R.id.engineStatus)
        bottomNav = findViewById(R.id.bottomNav)
        pageDownload = findViewById(R.id.pageDownload)
        pageBrowser = findViewById(R.id.pageBrowser)
        pageList = findViewById(R.id.pageList)
        webView = findViewById(R.id.webView)
        addressInput = findViewById(R.id.addressInput)
        webProgress = findViewById(R.id.webProgress)
        fabGrab = findViewById(R.id.fabGrab)
        recycler = findViewById(R.id.recycler)
        emptyText = findViewById(R.id.emptyText)

        findViewById<MaterialButton>(R.id.btnPaste).setOnClickListener { pasteClipboard() }
        findViewById<MaterialButton>(R.id.btnAnalyze).setOnClickListener { analyze() }
        findViewById<MaterialButton>(R.id.btnDownload).setOnClickListener {
            enqueue(urlInput.text.toString().trim(), selectedMode(), switchPlaylist.isChecked, "", "", "", "")
        }

        adapter = DownloadAdapter(
            onMain = { item -> onItemMain(item) },
            onShare = { item -> shareItem(item) },
            onDelete = { item -> deleteItem(item) },
        )
        recycler.layoutManager = LinearLayoutManager(this)
        recycler.adapter = adapter

        bottomNav.setOnItemSelectedListener { mi ->
            when (mi.itemId) {
                R.id.nav_download -> showPage("download")
                R.id.nav_browser -> showPage("browser")
                R.id.nav_list -> showPage("list")
            }
            true
        }

        setupBrowser()
        if (savedInstanceState == null) {
            bottomNav.selectedItemId = R.id.nav_browser
            showPage("browser")
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (pageBrowser.visibility == View.VISIBLE && webView.canGoBack()) {
                    webView.goBack()
                } else if (pageBrowser.visibility != View.VISIBLE) {
                    bottomNav.selectedItemId = R.id.nav_browser
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }

        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        DownloadStore.addListener(storeListener)
        Engine.addListener(engineListener)
        refreshList()
        refreshEngine()
        App.main.post(poller)
    }

    override fun onStop() {
        App.main.removeCallbacks(poller)
        DownloadStore.removeListener(storeListener)
        Engine.removeListener(engineListener)
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    // ---------- Menu ⋮ ----------

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menu.add(0, 1, 0, "Mettre à jour le moteur")
        menu.add(0, 2, 1, "Vider la liste des terminés")
        menu.add(0, 3, 2, "Ouvrir le dossier OpenDM")
        menu.add(0, 4, 3, "À propos")
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        when (item.itemId) {
            1 -> {
                toast("Mise à jour du moteur…")
                thread {
                    val msg = try { Engine.autoUpdate(application, force = true) } catch (e: Throwable) { e.message ?: "Erreur" }
                    runOnUiThread { toast(msg) }
                }
            }
            2 -> DownloadStore.clearFinished()
            3 -> openDownloadsFolder()
            4 -> MaterialAlertDialogBuilder(this)
                .setTitle("OpenDM")
                .setMessage(
                    "Gestionnaire de téléchargements sans publicité.\n\n" +
                        "Moteur : yt-dlp + FFmpeg intégrés, mis à jour automatiquement.\n" +
                        "Fichiers rangés dans Téléchargements/OpenDM.\n\n" + engineStatus.text
                )
                .setPositiveButton("OK", null)
                .show()
            else -> return super.onOptionsItemSelected(item)
        }
        return true
    }

    // ---------- Navigation ----------

    private fun showPage(name: String) {
        pageDownload.visibility = if (name == "download") View.VISIBLE else View.GONE
        pageBrowser.visibility = if (name == "browser") View.VISIBLE else View.GONE
        pageList.visibility = if (name == "list") View.VISIBLE else View.GONE
        if (name == "browser" && !browserStarted) {
            browserStarted = true
            loadAddress("https://www.google.com")
        }
        hideKeyboard()
    }

    private fun selectTab(name: String) {
        bottomNav.selectedItemId = when (name) {
            "browser" -> R.id.nav_browser
            "list" -> R.id.nav_list
            else -> R.id.nav_download
        }
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        intent.getStringExtra(EXTRA_TAB)?.let { selectTab(it) }
        if (intent.action == Intent.ACTION_SEND) {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
            val url = Regex("https?://\\S+").find(text)?.value ?: return
            selectTab("download")
            urlInput.setText(url)
            chooseFormatThen(url, "", "", "", "", emptyList())
        }
    }

    // ---------- Onglet Télécharger ----------

    private fun selectedMode(): String = when (qualityGroup.checkedChipId) {
        R.id.q1080 -> "1080"
        R.id.q720 -> "720"
        R.id.q480 -> "480"
        R.id.qAudio -> "audio"
        else -> "best"
    }

    private fun pasteClipboard() {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()?.trim()
        if (text.isNullOrEmpty()) { toast("Le presse-papiers est vide"); return }
        val url = Regex("https?://\\S+").find(text)?.value ?: text
        urlInput.setText(url)
    }

    private fun normalizeUrl(raw: String): String? {
        val t = raw.trim()
        if (t.isEmpty()) return null
        val found = Regex("https?://\\S+").find(t)?.value
        if (found != null) return found
        if (!t.contains(' ') && t.contains('.')) return "https://$t"
        return null
    }

    private fun analyze() {
        val url = normalizeUrl(urlInput.text.toString()) ?: run { toast("Colle d'abord un lien"); return }
        hideKeyboard()
        infoCard.visibility = View.VISIBLE
        infoThumb.setImageDrawable(null)
        infoTitle.text = "Analyse en cours…"
        infoDetails.text = ""
        thread {
            try {
                Engine.ensureInit(application)
                val req = YoutubeDLRequest(url)
                req.addOption("--no-playlist")
                req.addOption("--no-warnings")
                val info = YoutubeDL.getInstance().getInfo(req)
                val heights = info.formats?.mapNotNull { f -> f.height.takeIf { h -> h > 0 } }
                    ?.distinct()?.sortedDescending()?.take(6) ?: emptyList()
                val dur = info.duration
                val details = buildString {
                    if (dur > 0) append("Durée : ${dur / 60} min ${dur % 60} s\n")
                    if (heights.isNotEmpty()) append("Qualités : " + heights.joinToString(" · ") { h -> "${h}p" } + "\n")
                    info.uploader?.let { u -> append("Source : $u") }
                }
                val bmp = info.thumbnail?.let { t -> loadBitmap(t) }
                runOnUiThread {
                    infoTitle.text = info.title ?: url
                    infoDetails.text = details.trim()
                    if (bmp != null) infoThumb.setImageBitmap(bmp) else infoThumb.visibility = View.GONE
                }
            } catch (e: Throwable) {
                runOnUiThread {
                    infoTitle.text = "Analyse impossible"
                    infoDetails.text = DownloadService.friendlyError(e.message ?: "Erreur inconnue")
                    infoThumb.visibility = View.GONE
                }
            }
        }
    }

    private fun loadBitmap(url: String): Bitmap? = try {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 8000; c.readTimeout = 8000
        c.inputStream.use { BitmapFactory.decodeStream(it) }
    } catch (_: Exception) { null }

    private fun enqueue(
        rawUrl: String, mode: String, playlist: Boolean,
        referer: String, ua: String, cookies: String, title: String,
    ) {
        val url = normalizeUrl(rawUrl) ?: run { toast("Colle d'abord un lien valide"); return }
        val item = DlItem(
            url = url, title = title, mode = mode, playlist = playlist,
            referer = referer, userAgent = ua, cookies = cookies,
        )
        DownloadStore.add(item)
        DownloadService.start(this, item.id)
        toast("Téléchargement lancé")
        selectTab("list")
    }

    private fun askQualityThen(action: (String) -> Unit) {
        val labels = arrayOf("Meilleure qualité", "1080p", "720p", "480p", "Audio MP3")
        val modes = arrayOf("best", "1080", "720", "480", "audio")
        MaterialAlertDialogBuilder(this)
            .setTitle("Qualité")
            .setItems(labels) { _, which -> action(modes[which]) }
            .setNegativeButton("Annuler", null)
            .show()
    }

    // ---------- Onglet Navigateur ----------

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupBrowser() {
        val s = webView.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.mediaPlaybackRequiresUserGesture = true
        s.loadWithOverviewMode = true
        s.useWideViewPort = true
        s.builtInZoomControls = true
        s.displayZoomControls = false
        s.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        s.setSupportMultipleWindows(true) // + onCreateWindow = false → pop-ups bloquées
        s.javaScriptCanOpenWindowsAutomatically = false
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url.toString()
                if (!u.startsWith("http://") && !u.startsWith("https://")) return true // intent://, market:// … bloqués
                if (AdBlock.isAd(u)) return true
                return false
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val u = request.url.toString()
                if (AdBlock.isAd(u)) {
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                if (!AdBlock.isAdMedia(u) && (AdBlock.isMedia(u) || (u.contains("googlevideo.com/videoplayback") && sniffed.isEmpty()))) {
                    runOnUiThread { addSniffed(u) }
                }
                return null
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                sniffed.clear()
                pageInfo = JSONObject()
                updateFab()
                if (!addressInput.hasFocus()) addressInput.setText(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (!addressInput.hasFocus()) addressInput.setText(url)
                inspectPage(null)
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                // les sites « appli » (YouTube, TikTok…) changent d'URL sans recharger la page
                if (!addressInput.hasFocus()) addressInput.setText(url)
                if (!isReload) { sniffed.clear(); pageInfo = JSONObject(); updateFab() }
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                webProgress.progress = newProgress
                webProgress.visibility = if (newProgress >= 100) View.INVISIBLE else View.VISIBLE
            }

            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean = false
        }
        // lien de fichier direct (bouton « Télécharger » d'un site)
        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            val name = URLUtil.guessFileName(url, contentDisposition, mimetype)
            val page = webView.url ?: ""
            MaterialAlertDialogBuilder(this)
                .setTitle("Télécharger ce fichier ?")
                .setMessage(name)
                .setPositiveButton("Télécharger") { _, _ ->
                    enqueue(url, "best", false, page, userAgent, CookieManager.getInstance().getCookie(url) ?: "", name)
                }
                .setNegativeButton("Annuler", null)
                .show()
        }

        addressInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                loadAddress(addressInput.text.toString()); true
            } else false
        }
        findViewById<ImageButton>(R.id.btnBack).setOnClickListener { if (webView.canGoBack()) webView.goBack() }
        findViewById<ImageButton>(R.id.btnReload).setOnClickListener { webView.reload() }
        fabGrab.setOnClickListener { grabFromBrowser() }
        setupDraggableFab()
        updateFab()
    }

    private fun loadAddress(raw: String) {
        val t = raw.trim()
        if (t.isEmpty()) return
        val url = when {
            t.startsWith("http://") || t.startsWith("https://") -> t
            !t.contains(' ') && t.contains('.') -> "https://$t"
            else -> "https://www.google.com/search?q=" + Uri.encode(t)
        }
        webView.loadUrl(url)
        hideKeyboard()
    }

    private fun addSniffed(u: String) {
        if (sniffed.size >= 40 || !sniffed.add(u)) return
        updateFab()
    }

    /** Analyse la page (lecteur vidéo, sources, ID YouTube) puis met à jour le bouton. */
    private fun inspectPage(then: (() -> Unit)?) {
        val url = webView.url
        if (url.isNullOrBlank() || url.startsWith("about:")) { then?.invoke(); return }
        webView.evaluateJavascript(DETECT_JS) { raw ->
            try {
                val str = JSONTokener(raw).nextValue()
                if (str is String) pageInfo = JSONObject(str)
            } catch (_: Exception) {
            }
            updateFab()
            then?.invoke()
        }
    }

    private fun pageSrcs(): List<String> {
        val out = mutableListOf<String>()
        val arr = pageInfo.optJSONArray("srcs") ?: return out
        for (i in 0 until arr.length()) {
            val u = arr.optString(i)
            if (u.startsWith("http") && !out.contains(u)) out.add(u)
        }
        return out
    }

    /** L'URL de la vidéo à donner au moteur pour la page en cours. */
    private fun pageTarget(): String {
        val href = pageInfo.optString("href").ifBlank { webView.url ?: "" }
        val vid = pageInfo.optString("vid")
        if (vid.isNotBlank() && href.contains("youtube.com")) return "https://www.youtube.com/watch?v=$vid"
        return href.substringBefore('#').ifBlank { href }
    }

    private fun isKnownVideoPage(u: String): Boolean = Regex(
        "(youtube\\.com/(watch|shorts/|live/)|youtu\\.be/|tiktok\\.com/.+/video/|instagram\\.com/(reel|reels|p|tv)/|" +
            "(twitter|x)\\.com/.+/status/|facebook\\.com/.+/videos?/|facebook\\.com/(reel|watch)|fb\\.watch/|vimeo\\.com/\\d+|" +
            "dailymotion\\.com/video/|twitch\\.tv/videos/|reddit\\.com/r/.+/comments/|soundcloud\\.com/.+/.+)",
        RegexOption.IGNORE_CASE
    ).containsMatchIn(u)

    private fun updateFab() {
        val vid = pageInfo.optString("vid")
        val href = pageInfo.optString("href").ifBlank { webView.url ?: "" }
        captured = sniffed.isNotEmpty() || pageSrcs().isNotEmpty() || vid.isNotBlank() ||
            pageInfo.optBoolean("playing") || isKnownVideoPage(href)
        val color = if (captured) Color.parseColor("#EF4444") else Color.parseColor("#475569")
        fabGrab.backgroundTintList = ColorStateList.valueOf(color)
        fabGrab.contentDescription = if (captured) "Vidéo détectée : télécharger" else "Télécharger"
        if (captured && !wasCaptured) {
            fabGrab.animate().scaleX(1.25f).scaleY(1.25f).setDuration(180).withEndAction {
                fabGrab.animate().scaleX(1f).scaleY(1f).setDuration(180).start()
            }.start()
        }
        wasCaptured = captured
    }

    /** Bouton flottant déplaçable : glisser pour le placer, toucher pour télécharger. */
    @SuppressLint("ClickableViewAccessibility")
    private fun setupDraggableFab() {
        val prefs = getSharedPreferences("ui", 0)
        var offX = 0f; var offY = 0f; var downX = 0f; var downY = 0f; var moved = false
        val slop = resources.displayMetrics.density * 10
        fabGrab.setOnTouchListener { v, e ->
            val parent = v.parent as View
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    offX = v.x - e.rawX; offY = v.y - e.rawY
                    downX = e.rawX; downY = e.rawY; moved = false
                    true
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
                        val fx = v.x / (parent.width - v.width).coerceAtLeast(1)
                        val fy = v.y / (parent.height - v.height).coerceAtLeast(1)
                        prefs.edit().putFloat("fab_x", fx).putFloat("fab_y", fy).apply()
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> true
                else -> false
            }
        }
        // remet le bouton là où tu l'avais laissé
        fabGrab.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                val parent = v.parent as View
                if (parent.width == 0) return
                v.removeOnLayoutChangeListener(this)
                val fx = prefs.getFloat("fab_x", -1f)
                val fy = prefs.getFloat("fab_y", -1f)
                if (fx >= 0f && fy >= 0f) {
                    v.x = fx * (parent.width - v.width)
                    v.y = fy * (parent.height - v.height)
                }
            }
        })
    }

    /** Vidéos réellement captées (sans les pubs), les flux complets d'abord. */
    private fun capturedStreams(): List<String> =
        (pageSrcs() + sniffed.toList()).distinct()
            .filter { u -> !u.contains("googlevideo.com") && !AdBlock.isAdMedia(u) }
            .sortedBy { u -> if (u.contains(".m3u8") || u.contains(".mpd")) 0 else 1 }

    private fun grabFromBrowser() {
        val page = webView.url
        if (page.isNullOrBlank() || page.startsWith("about:")) { toast("Ouvre d'abord une page"); return }
        inspectPage {
            val ua = webView.settings.userAgentString ?: ""
            val title = pageInfo.optString("title").ifBlank { webView.title ?: "" }
            val target = pageTarget()
            val streams = capturedStreams()
            val cookies = CookieJar.collect(page, target, *streams.toTypedArray())
            chooseFormatThen(target, page, ua, cookies, title, streams)
        }
    }

    private fun waitingDialog(title: String, onCancel: () -> Unit): androidx.appcompat.app.AlertDialog {
        val bar = ProgressBar(this).apply { isIndeterminate = true; setPadding(40, 40, 40, 40) }
        return MaterialAlertDialogBuilder(this)
            .setTitle(title)
            .setView(bar)
            .setNegativeButton("Annuler") { _, _ -> onCancel() }
            .show()
    }

    /**
     * Interroge le moteur pour lister les formats réels, puis lance le téléchargement choisi.
     * Si le site bloque l'analyse, propose les vidéos captées pendant la lecture.
     */
    private fun chooseFormatThen(
        target: String, referer: String, ua: String, cookies: String, pageTitle: String,
        streams: List<String>,
    ) {
        var cancelled = false
        val waiting = waitingDialog("Recherche des formats…") { cancelled = true }
        thread {
            try {
                Engine.ensureInit(application)
                val req = YoutubeDLRequest(target)
                req.addOption("--no-playlist")
                req.addOption("--no-warnings")
                if (referer.isNotBlank() && referer != target) req.addOption("--referer", referer)
                if (ua.isNotBlank()) req.addOption("--user-agent", ua)
                CookieJar.writeFile(File(cacheDir, "cookies/probe.txt"), cookies, target)?.let { f ->
                    req.addOption("--cookies", f.absolutePath)
                }
                val info = YoutubeDL.getInstance().getInfo(req)
                val formats = info.formats ?: arrayListOf()
                val audioSize = formats.filter { f -> f.vcodec == "none" && f.acodec != null && f.acodec != "none" }
                    .maxOfOrNull { f -> if (f.fileSize > 0) f.fileSize else f.fileSizeApproximate } ?: 0L
                val heights = formats.filter { f -> f.height > 0 && f.vcodec != "none" }
                    .groupBy { f -> f.height }.toSortedMap(compareByDescending { h -> h })
                val labels = mutableListOf<String>()
                val modes = mutableListOf<String>()
                for ((h, list) in heights) {
                    val best = list.maxOfOrNull { f -> if (f.fileSize > 0) f.fileSize else f.fileSizeApproximate } ?: 0L
                    val hasAudio = list.any { f -> f.acodec != null && f.acodec != "none" }
                    val total = best + if (hasAudio) 0L else audioSize
                    val fps = list.maxOfOrNull { f -> f.fps } ?: 0
                    labels.add("${h}p" + (if (fps > 30) " ${fps}i/s" else "") + " · MP4" + (if (total > 0) " · ~" + fmtSize(total) else ""))
                    modes.add(h.toString())
                }
                if (labels.isEmpty()) {
                    val sz = if (info.fileSize > 0) info.fileSize else info.fileSizeApproximate
                    labels.add("Meilleure qualité" + if (sz > 0) " · ~" + fmtSize(sz) else "")
                    modes.add("best")
                }
                labels.add("Audio seul · MP3" + if (audioSize > 0) " · ~" + fmtSize(audioSize) else "")
                modes.add("audio")
                val others = streams.filter { u -> u != target }
                if (others.isNotEmpty()) {
                    labels.add("Autres vidéos captées sur la page (${others.size})…")
                    modes.add("__streams")
                }
                val title = info.title ?: pageTitle
                runOnUiThread {
                    waiting.dismiss()
                    if (cancelled || isFinishing) return@runOnUiThread
                    MaterialAlertDialogBuilder(this)
                        .setTitle(title.take(80))
                        .setItems(labels.toTypedArray()) { _, which ->
                            if (modes[which] == "__streams") showStreams(others, referer, ua, cookies, title, null)
                            else enqueue(target, modes[which], false, referer, ua, cookies, title)
                        }
                        .setNegativeButton("Annuler", null)
                        .show()
                }
            } catch (e: Throwable) {
                val others = streams.filter { u -> u != target }
                runOnUiThread {
                    waiting.dismiss()
                    if (cancelled || isFinishing) return@runOnUiThread
                    if (others.isNotEmpty()) {
                        // le site bloque l'analyse : on passe directement par les vidéos captées
                        showStreams(others, referer, ua, cookies, pageTitle, "Le site bloque l'analyse : choisis la vidéo captée")
                    } else {
                        MaterialAlertDialogBuilder(this)
                            .setTitle("Formats introuvables")
                            .setMessage(
                                DownloadService.friendlyError(e.message ?: "Erreur inconnue") +
                                    "\n\nAstuce : lance la lecture de la vidéo (après la pub), attends quelques secondes, puis touche à nouveau le bouton."
                            )
                            .setPositiveButton("Essayer quand même") { _, _ ->
                                enqueue(target, "best", false, referer, ua, cookies, pageTitle)
                            }
                            .setNegativeButton("Fermer", null)
                            .show()
                    }
                }
            }
        }
    }

    /** Liste des vidéos captées, avec leur taille réelle (les petites sont sûrement des pubs). */
    private fun showStreams(streams: List<String>, referer: String, ua: String, cookies: String, title: String, header: String?) {
        var cancelled = false
        val waiting = waitingDialog("Vérification des vidéos captées…") { cancelled = true }
        thread {
            val sizes = streams.take(12).map { u -> if (u.contains(".m3u8") || u.contains(".mpd")) -1L else headSize(u, referer, ua) }
            val items = streams.take(12).zip(sizes).sortedWith(compareBy({ p -> if (p.second == -1L) 0 else 1 }, { p -> -p.second }))
            val labels = items.map { (u, sz) ->
                val tail = (Uri.parse(u).lastPathSegment ?: u).take(30)
                when {
                    sz == -1L && u.contains(".mpd") -> "Flux vidéo DASH · plusieurs qualités"
                    sz == -1L -> "Flux vidéo HLS · plusieurs qualités"
                    sz in 1 until 5_000_000L -> "Petite vidéo · " + fmtSize(sz) + " (sûrement une pub)"
                    sz > 0 -> "Vidéo · " + fmtSize(sz) + " · " + tail
                    else -> "Vidéo · taille inconnue · " + tail
                }
            }
            runOnUiThread {
                waiting.dismiss()
                if (cancelled || isFinishing) return@runOnUiThread
                MaterialAlertDialogBuilder(this)
                    .setTitle(header ?: "Vidéos captées")
                    .setItems(labels.toTypedArray()) { _, which ->
                        val u = items[which].first
                        val c = cookies + "\n" + CookieJar.collect(u)
                        chooseFormatThen(u, referer, ua, c.trim(), title, emptyList())
                    }
                    .setNegativeButton("Fermer", null)
                    .show()
            }
        }
    }

    private fun headSize(u: String, referer: String, ua: String): Long = try {
        val c = URL(u).openConnection() as HttpURLConnection
        c.requestMethod = "HEAD"
        c.connectTimeout = 6000; c.readTimeout = 6000
        if (ua.isNotBlank()) c.setRequestProperty("User-Agent", ua)
        if (referer.isNotBlank()) c.setRequestProperty("Referer", referer)
        CookieManager.getInstance().getCookie(u)?.let { ck -> c.setRequestProperty("Cookie", ck) }
        c.connect()
        val len = c.contentLengthLong
        c.disconnect()
        if (len > 0) len else 0L
    } catch (_: Exception) { 0L }

    private fun fmtSize(b: Long): String = when {
        b >= 1_073_741_824L -> String.format("%.1f Go", b / 1_073_741_824.0)
        b >= 1_048_576L -> String.format("%.0f Mo", b / 1_048_576.0)
        else -> String.format("%.0f Ko", b / 1024.0)
    }

    // ---------- Onglet Mes fichiers ----------

    private fun refreshList() {
        if (!::adapter.isInitialized) return
        val list = DownloadStore.all()
        adapter.submit(list)
        emptyText.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun refreshEngine() {
        engineStatus.text = Engine.status
        engineStatus.setTextColor(ContextCompat.getColor(this, if (Engine.statusOk) R.color.ok else R.color.muted))
    }

    private fun onItemMain(item: DlItem) {
        when (item.status) {
            DlItem.STATUS_QUEUED, DlItem.STATUS_RUNNING -> DownloadService.cancel(this, item.id)
            DlItem.STATUS_DONE -> openItem(item)
            else -> {
                DownloadStore.update(item.id) { it.status = DlItem.STATUS_QUEUED; it.error = ""; it.progress = 0f; it.line = "" }
                DownloadService.start(this, item.id)
            }
        }
    }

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

    private fun deleteItem(item: DlItem) {
        val running = item.status == DlItem.STATUS_RUNNING || item.status == DlItem.STATUS_QUEUED
        val hasFile = item.status == DlItem.STATUS_DONE && item.uris.isNotEmpty()
        val b = MaterialAlertDialogBuilder(this).setTitle("Supprimer ?")
            .setNegativeButton("Annuler", null)
        if (hasFile) {
            b.setMessage("Retirer de la liste seulement, ou supprimer aussi le fichier du téléphone ?")
            b.setNeutralButton("Liste seulement") { _, _ -> DownloadStore.remove(item.id) }
            b.setPositiveButton("Supprimer le fichier") { _, _ ->
                var failed = false
                for (u in item.uris) {
                    try { contentResolver.delete(Uri.parse(u), null, null) } catch (_: Exception) { failed = true }
                }
                DownloadStore.remove(item.id)
                if (failed) toast("Retiré de la liste. Supprime le fichier depuis Mes fichiers > Téléchargements > OpenDM.")
            }
        } else {
            b.setMessage("Retirer ce téléchargement de la liste ?")
            b.setPositiveButton("Supprimer") { _, _ ->
                if (running) DownloadService.cancel(this, item.id)
                DownloadStore.remove(item.id)
            }
        }
        b.show()
    }

    private fun openDownloadsFolder() {
        try {
            startActivity(Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            toast("Ouvre l'appli Mes fichiers > Téléchargements > OpenDM")
        }
    }

    // ---------- Utilitaires ----------

    private fun hideKeyboard() {
        val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        currentFocus?.let { imm.hideSoftInputFromWindow(it.windowToken, 0) }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    companion object {
        const val EXTRA_TAB = "tab"

        private const val DETECT_JS = """(function(){
var r={href:location.href,title:document.title||'',vid:'',srcs:[],playing:false};
try{var p=document.getElementById('movie_player');if(p&&p.getVideoData){var d=p.getVideoData();if(d&&d.video_id){r.vid=d.video_id;if(d.title)r.title=d.title;}}}catch(e){}
try{if(!r.vid){var m=location.href.match(/[?&]v=([\w-]{11})|shorts\/([\w-]{11})/);if(m)r.vid=m[1]||m[2];}}catch(e){}
try{var vs=document.querySelectorAll('video,audio,video source,audio source');for(var i=0;i<vs.length;i++){var e=vs[i];var s=e.currentSrc||e.src;var d=(e.duration>0&&isFinite(e.duration))?e.duration:0;if(s&&s.indexOf('http')===0&&!(d>0&&d<45))r.srcs.push(s);if((e.tagName==='VIDEO'||e.tagName==='AUDIO')&&!e.paused&&e.currentTime>0)r.playing=true;}}catch(e){}
try{var og=document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"]');for(var j=0;j<og.length;j++){if(og[j].content)r.srcs.push(og[j].content);}}catch(e){}
return JSON.stringify(r);})()"""
    }
}
