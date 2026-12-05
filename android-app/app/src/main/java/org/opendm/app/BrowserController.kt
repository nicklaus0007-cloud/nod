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
import java.io.ByteArrayInputStream

/** Navigateur à onglets avec page d'accueil, bloqueur de pubs et détection des vidéos. */
class BrowserController(private val act: MainActivity) {

    inner class Tab {
        val web: WebView = createWebView(this)
        val sniffed = LinkedHashSet<String>()
        var info = JSONObject()
        var home = true
        var lastPrefetch = ""
    }

    private val tabs = mutableListOf<Tab>()
    private var current = 0
    private val prefs = act.getSharedPreferences("browser", 0)

    private val tabCount: TextView = act.findViewById(R.id.tabCount)
    private val address: EditText = act.findViewById(R.id.addressInput)
    private val clearUrl: ImageButton = act.findViewById(R.id.btnClearUrl)
    private val adblockBtn: ImageButton = act.findViewById(R.id.btnAdblock)
    private val progress: ProgressBar = act.findViewById(R.id.webProgress)
    private val webHolder: FrameLayout = act.findViewById(R.id.webHolder)
    private val homeView: ScrollView = act.findViewById(R.id.homeView)
    private val homeSearch: EditText = act.findViewById(R.id.homeSearch)
    private val shortcutsRow: LinearLayout = act.findViewById(R.id.shortcutsRow)
    private val recentTitle: TextView = act.findViewById(R.id.recentTitle)
    private val recentGrid: GridLayout = act.findViewById(R.id.recentGrid)
    val fab: FloatingActionButton = act.findViewById(R.id.fabGrab)

    private var wasCaptured = false

    val tab: Tab get() = tabs[current]

    fun setup() {
        tabCount.setOnClickListener { showTabs() }
        act.findViewById<ImageButton>(R.id.btnHome).setOnClickListener { goHome() }
        clearUrl.setOnClickListener { address.setText(""); address.requestFocus(); showKeyboard(address) }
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
            if (!tab.home) tab.web.reload()
        }
        refreshAdblockIcon()
        fab.setOnClickListener { grab() }
        setupDraggableFab()
        buildShortcuts()
        restoreTabs()
    }

    private fun refreshAdblockIcon() {
        adblockBtn.imageTintList = ColorStateList.valueOf(
            ContextCompat.getColor(act, if (Settings.adblock) R.color.fabHot else R.color.muted)
        )
    }

    // ---------------- Onglets ----------------

    private fun restoreTabs() {
        val arr = try { JSONArray(prefs.getString("tabs", "[]")) } catch (_: Exception) { JSONArray() }
        for (i in 0 until arr.length()) {
            val t = Tab()
            tabs.add(t)
            val u = arr.optString(i)
            if (u.isNotBlank()) { t.home = false; t.web.loadUrl(u) }
        }
        if (tabs.isEmpty()) tabs.add(Tab())
        current = prefs.getInt("current", 0).coerceIn(0, tabs.size - 1)
        showCurrent()
    }

    fun saveTabs() {
        val arr = JSONArray()
        tabs.forEach { t -> arr.put(if (t.home) "" else (t.web.url ?: "")) }
        prefs.edit().putString("tabs", arr.toString()).putInt("current", current).apply()
    }

    private fun showCurrent() {
        webHolder.removeAllViews()
        val t = tab
        (t.web.parent as? ViewGroup)?.removeView(t.web)
        webHolder.addView(t.web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        homeView.visibility = if (t.home) View.VISIBLE else View.GONE
        if (t.home) buildRecent()
        address.setText(if (t.home) "" else (t.web.url ?: ""))
        tabCount.text = tabs.size.toString()
        progress.visibility = View.INVISIBLE
        updateFab()
        saveTabs()
    }

    fun newTab(url: String?) {
        val t = Tab()
        tabs.add(t)
        current = tabs.size - 1
        if (!url.isNullOrBlank()) { t.home = false; t.web.loadUrl(url) }
        showCurrent()
    }

    private fun closeTab(i: Int) {
        val t = tabs.removeAt(i)
        t.web.destroy()
        if (tabs.isEmpty()) tabs.add(Tab())
        if (current >= tabs.size) current = tabs.size - 1
        else if (i < current) current--
        showCurrent()
    }

    private fun showTabs() {
        val dlg = BottomSheetDialog(act)
        val v = LayoutInflater.from(act).inflate(R.layout.sheet_tabs, null)
        val list = v.findViewById<LinearLayout>(R.id.tabsList)
        fun fill() {
            list.removeAllViews()
            tabs.forEachIndexed { i, t ->
                val row = LayoutInflater.from(act).inflate(R.layout.item_tab, list, false)
                val url = if (t.home) "" else (t.web.url ?: "")
                row.findViewById<TextView>(R.id.tabTitle).text = if (t.home) "Accueil" else (t.web.title ?: url)
                row.findViewById<TextView>(R.id.tabUrl).text = if (t.home) "Nouvel onglet" else url
                val host = Uri.parse(url).host
                val icon = row.findViewById<ImageView>(R.id.tabIcon)
                if (host != null) Thumbs.load(icon, "fav:$host") { Thumbs.url(Thumbs.favicon(host)) } else icon.setImageResource(R.drawable.ic_home)
                if (i == current) row.setBackgroundColor(ContextCompat.getColor(act, R.color.pill))
                row.setOnClickListener { current = i; showCurrent(); dlg.dismiss() }
                row.findViewById<ImageButton>(R.id.tabClose).setOnClickListener {
                    closeTab(i)
                    fill()
                }
                list.addView(row)
            }
        }
        fill()
        v.findViewById<MaterialButton>(R.id.btnNewTab).setOnClickListener { newTab(null); dlg.dismiss() }
        v.findViewById<MaterialButton>(R.id.btnCloseOthers).setOnClickListener {
            val keep = tab
            tabs.filter { t -> t !== keep }.forEach { t -> t.web.destroy() }
            tabs.clear(); tabs.add(keep); current = 0
            showCurrent(); dlg.dismiss()
        }
        dlg.setContentView(v)
        dlg.show()
    }

    // ---------------- Navigation ----------------

    fun open(raw: String) {
        val t = raw.trim()
        if (t.isEmpty()) return
        val url = when {
            t.startsWith("http://") || t.startsWith("https://") -> t
            !t.contains(' ') && t.contains('.') -> "https://$t"
            else -> "https://www.google.com/search?q=" + Uri.encode(t)
        }
        tab.home = false
        homeView.visibility = View.GONE
        tab.web.loadUrl(url)
        address.setText(url)
        homeSearch.setText("")
        hideKeyboard()
        updateFab()
    }

    fun goHome() {
        tab.home = true
        homeView.visibility = View.VISIBLE
        address.setText("")
        buildRecent()
        updateFab()
        saveTabs()
    }

    fun canGoBack(): Boolean = !tab.home && tab.web.canGoBack()
    fun goBack() = tab.web.goBack()
    fun isHome(): Boolean = tab.home
    fun reload() { if (!tab.home) tab.web.reload() }
    fun forward() { if (!tab.home && tab.web.canGoForward()) tab.web.goForward() }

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

    // ---------------- WebView ----------------

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(t: Tab): WebView {
        val w = WebView(act)
        val s = w.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.mediaPlaybackRequiresUserGesture = true
        s.loadWithOverviewMode = true
        s.useWideViewPort = true
        s.builtInZoomControls = true
        s.displayZoomControls = false
        s.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        s.setSupportMultipleWindows(true)
        s.javaScriptCanOpenWindowsAutomatically = false
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true)

        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url.toString()
                if (!u.startsWith("http://") && !u.startsWith("https://")) return true
                if (Settings.adblock && AdBlock.isAd(u)) return true
                return false
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val u = request.url.toString()
                if (Settings.adblock && AdBlock.isAd(u)) {
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                if (!AdBlock.isAdMedia(u) && AdBlock.isMedia(u)) {
                    App.main.post {
                        if (t.sniffed.size < 40 && t.sniffed.add(u) && t === tab) updateFab()
                    }
                }
                return null
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                t.sniffed.clear(); t.info = JSONObject(); t.lastPrefetch = ""
                if (t === tab) { if (!address.hasFocus()) address.setText(url); updateFab() }
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (t === tab && !address.hasFocus() && !t.home) address.setText(url)
                recordRecent(url, view.title)
                if (t === tab) inspect(null)
                saveTabs()
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                if (t === tab && !address.hasFocus() && !t.home) address.setText(url)
                if (!isReload) { t.sniffed.clear(); t.info = JSONObject(); t.lastPrefetch = ""; if (t === tab) updateFab() }
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (t !== tab) return
                progress.progress = newProgress
                progress.visibility = if (newProgress >= 100 || t.home) View.INVISIBLE else View.VISIBLE
            }

            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean = false
        }
        w.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            val name = URLUtil.guessFileName(url, contentDisposition, mimetype)
            val page = w.url ?: ""
            act.openFormatSheet(url, page, userAgent, CookieJar.collect(page, url), name.substringBeforeLast('.'), emptyList())
        }
        return w
    }

    // ---------------- Détection vidéo ----------------

    /** Analyse la page en cours (lecteur, sources, ID YouTube), puis met à jour la bulle. */
    fun inspect(then: (() -> Unit)?) {
        val t = tab
        if (t.home || t.web.url.isNullOrBlank()) { updateFab(); then?.invoke(); return }
        t.web.evaluateJavascript(DETECT_JS) { raw ->
            try {
                val str = JSONTokener(raw).nextValue()
                if (str is String) t.info = JSONObject(str)
            } catch (_: Exception) {
            }
            if (t === tab) updateFab()
            then?.invoke()
        }
    }

    private fun pageSrcs(t: Tab): List<String> {
        val out = mutableListOf<String>()
        val arr = t.info.optJSONArray("srcs") ?: return out
        for (i in 0 until arr.length()) {
            val u = arr.optString(i)
            if (u.startsWith("http") && !out.contains(u)) out.add(u)
        }
        return out
    }

    private fun target(t: Tab): String {
        val href = t.info.optString("href").ifBlank { t.web.url ?: "" }
        val vid = t.info.optString("vid")
        if (vid.isNotBlank() && href.contains("youtube.com")) return "https://www.youtube.com/watch?v=$vid"
        return href.substringBefore('#').ifBlank { href }
    }

    private fun streams(t: Tab): List<String> = (pageSrcs(t) + t.sniffed.toList()).distinct()
        .filter { u -> !u.contains("googlevideo.com") && !AdBlock.isAdMedia(u) }
        .sortedBy { u -> if (u.contains(".m3u8") || u.contains(".mpd")) 0 else 1 }

    private fun isKnownVideoPage(u: String): Boolean = Regex(
        "(youtube\\.com/(watch|shorts/|live/)|youtu\\.be/|tiktok\\.com/.+/video/|instagram\\.com/(reel|reels|p|tv)/|" +
            "(twitter|x)\\.com/.+/status/|facebook\\.com/.+/videos?/|facebook\\.com/(reel|watch)|fb\\.watch/|vimeo\\.com/\\d+|" +
            "dailymotion\\.com/video/|twitch\\.tv/videos/|reddit\\.com/r/.+/comments/|soundcloud\\.com/.+/.+|view_video|/video/|/videos/)",
        RegexOption.IGNORE_CASE
    ).containsMatchIn(u)

    fun updateFab() {
        val t = tab
        if (t.home) { fab.visibility = View.GONE; return }
        fab.visibility = View.VISIBLE
        val href = t.info.optString("href").ifBlank { t.web.url ?: "" }
        val captured = t.sniffed.isNotEmpty() || pageSrcs(t).isNotEmpty() || t.info.optString("vid").isNotBlank() ||
            t.info.optBoolean("playing") || isKnownVideoPage(href)
        fab.backgroundTintList = ColorStateList.valueOf(ContextCompat.getColor(act, if (captured) R.color.fabHot else R.color.fabIdle))
        if (captured && !wasCaptured) {
            fab.animate().scaleX(1.2f).scaleY(1.2f).setDuration(160).withEndAction {
                fab.animate().scaleX(1f).scaleY(1f).setDuration(160).start()
            }.start()
        }
        wasCaptured = captured
        if (captured) prefetch(t)
    }

    /** Lance l'analyse des formats en arrière-plan dès qu'une vidéo est repérée. */
    private fun prefetch(t: Tab) {
        val target = target(t)
        if (target.isBlank() || target == t.lastPrefetch) return
        t.lastPrefetch = target
        val page = t.web.url ?: ""
        val st = streams(t)
        Probe.request(
            act.application, target, page, t.web.settings.userAgentString ?: "",
            CookieJar.collect(page, target, *st.toTypedArray()), st, t.info.optString("title").ifBlank { t.web.title ?: "" },
        )
    }

    private fun grab() {
        val t = tab
        if (t.home) return
        inspect {
            val page = t.web.url ?: ""
            val target = target(t)
            val st = streams(t)
            val title = t.info.optString("title").ifBlank { t.web.title ?: "" }
            act.openFormatSheet(target, page, t.web.settings.userAgentString ?: "", CookieJar.collect(page, target, *st.toTypedArray()), title, st)
        }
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

    companion object {
        private const val DETECT_JS = """(function(){
var r={href:location.href,title:document.title||'',vid:'',srcs:[],playing:false};
try{var p=document.getElementById('movie_player');if(p&&p.getVideoData){var d=p.getVideoData();if(d&&d.video_id){r.vid=d.video_id;if(d.title)r.title=d.title;}}}catch(e){}
try{if(!r.vid){var m=location.href.match(/[?&]v=([\w-]{11})|shorts\/([\w-]{11})/);if(m)r.vid=m[1]||m[2];}}catch(e){}
try{var vs=document.querySelectorAll('video,audio,video source,audio source');for(var i=0;i<vs.length;i++){var e=vs[i];var s=e.currentSrc||e.src;var d=(e.duration>0&&isFinite(e.duration))?e.duration:0;if(s&&s.indexOf('http')===0&&!(d>0&&d<45))r.srcs.push(s);if((e.tagName==='VIDEO'||e.tagName==='AUDIO')&&!e.paused&&e.currentTime>0&&!(d>0&&d<45))r.playing=true;}}catch(e){}
try{var og=document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"]');for(var j=0;j<og.length;j++){if(og[j].content)r.srcs.push(og[j].content);}}catch(e){}
return JSON.stringify(r);})()"""
    }
}
