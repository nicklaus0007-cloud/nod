package org.opendm.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream

/** Un onglet du navigateur, quel que soit le moteur (Chrome/WebView ou Firefox/GeckoView). */
abstract class EngineTab(protected val host: Host) {

    interface Host {
        fun onUrl(t: EngineTab, url: String, newPage: Boolean)
        fun onPageFinished(t: EngineTab, url: String)
        fun onProgress(t: EngineTab, p: Int)
        fun onMedia(t: EngineTab, url: String)
        fun onInfo(t: EngineTab)
        fun onDownload(t: EngineTab, url: String, ua: String, disposition: String?, mime: String?)
        /** appui long : type 0 = lien, 1 = image, 2 = vidéo, 3 = audio */
        fun onContextMenu(t: EngineTab, linkUri: String?, srcUri: String?, type: Int, linkText: String?)
    }

    val sniffed = LinkedHashSet<String>()
    var info = JSONObject()
    var home = true
    var lastPrefetch = ""
    var loading = false

    abstract val view: View
    abstract val url: String?
    abstract val title: String?
    abstract fun load(u: String)
    abstract fun canGoBack(): Boolean
    abstract fun goBack()
    abstract fun goForward()
    abstract fun reload()
    abstract fun destroy()
    abstract fun stop()
    /** vrai si la page est tout en haut (pour « tirer pour rafraîchir ») */
    abstract fun atTop(): Boolean
    abstract fun userAgent(): String
    /** Relit la page (lecteur, sources…) puis appelle cb. */
    abstract fun inspect(cb: () -> Unit)
    /** Cookies du navigateur pour ces adresses, au format « hôte<TAB>cookies » par ligne. */
    abstract fun cookies(urls: List<String>, cb: (String) -> Unit)
    open fun applyConfig() {}

    fun resetPage() { sniffed.clear(); info = JSONObject(); lastPrefetch = "" }

    companion object {
        const val DETECT_JS = """(function(){
var r={href:location.href,title:document.title||'',vid:'',srcs:[],playing:false};
try{var p=document.getElementById('movie_player');if(p&&p.getVideoData){var d=p.getVideoData();if(d&&d.video_id){r.vid=d.video_id;if(d.title)r.title=d.title;}}}catch(e){}
try{if(!r.vid){var m=location.href.match(/[?&]v=([\w-]{11})|shorts\/([\w-]{11})/);if(m)r.vid=m[1]||m[2];}}catch(e){}
try{var vs=document.querySelectorAll('video,audio,video source,audio source');for(var i=0;i<vs.length;i++){var e=vs[i];var s=e.currentSrc||e.src;var d=(e.duration>0&&isFinite(e.duration))?e.duration:0;if(s&&s.indexOf('http')===0&&!(d>0&&d<45))r.srcs.push(s);if((e.tagName==='VIDEO'||e.tagName==='AUDIO')&&!e.paused&&e.currentTime>0&&!(d>0&&d<45))r.playing=true;}}catch(e){}
try{var og=document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"]');for(var j=0;j<og.length;j++){if(og[j].content)r.srcs.push(og[j].content);}}catch(e){}
r.files=[];try{var seen={},fx=/\.(gif|pdf|zip|rar|7z|tar|gz|apk|epub|docx?|xlsx?|pptx?|odt|ods|csv|txt|png|jpe?g|webp|svg|bmp|heic|mp3|m4a|flac|wav|exe|msi|dmg|iso|torrent)(\?|#|$)/i;
var add=function(u){if(u&&u.indexOf('http')===0&&!seen[u]&&r.files.length<150){seen[u]=1;r.files.push(u);}};
var im=document.images;for(var k=0;k<im.length;k++){var g=im[k],gs=g.currentSrc||g.src;if(/\.gif(\?|#|$)/i.test(gs)||(g.naturalWidth>=200&&g.naturalHeight>=200))add(gs);}
var as=document.querySelectorAll('a[href]');for(var q=0;q<as.length;q++){var h=as[q].href;if(fx.test(h.split('#')[0]))add(h);}}catch(e){}
return JSON.stringify(r);})()"""
    }
}

/** Onglet moteur Chrome (WebView du téléphone). */
class WebTab(ctx: Context, host: Host) : EngineTab(host) {
    private val web: WebView = WebView(ctx)
    override val view: View get() = web
    override val url: String? get() = web.url
    override val title: String? get() = web.title

    init { setup() }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setup() {
        val s = web.settings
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
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        val tab = this

        web.webViewClient = object : WebViewClient() {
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
                if (!AdBlock.isAdMedia(u) && AdBlock.isMedia(u)) App.main.post { host.onMedia(tab, u) }
                return null
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                resetPage(); host.onUrl(tab, url, true)
            }

            override fun onPageFinished(view: WebView, url: String) { host.onPageFinished(tab, url) }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                if (!isReload) resetPage()
                host.onUrl(tab, url, !isReload)
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) { host.onProgress(tab, newProgress) }
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean = false
        }
        web.setDownloadListener { u, ua, cd, mime, _ -> host.onDownload(tab, u, ua, cd, mime) }
        // appui long sur un lien ou une image → menu contextuel
        web.setOnLongClickListener {
            val h = web.hitTestResult
            when (h.type) {
                WebView.HitTestResult.SRC_ANCHOR_TYPE -> { host.onContextMenu(tab, h.extra, null, 0, null); true }
                WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                    val img = h.extra
                    val handler = android.os.Handler(android.os.Looper.getMainLooper()) { m ->
                        host.onContextMenu(tab, m.data.getString("url"), img, 1, m.data.getString("title")); true
                    }
                    web.requestFocusNodeHref(handler.obtainMessage())
                    true
                }
                WebView.HitTestResult.IMAGE_TYPE -> { host.onContextMenu(tab, null, h.extra, 1, null); true }
                else -> false
            }
        }
    }

    override fun load(u: String) = web.loadUrl(u)
    override fun canGoBack() = web.canGoBack()
    override fun goBack() = web.goBack()
    override fun goForward() { if (web.canGoForward()) web.goForward() }
    override fun reload() = web.reload()
    override fun destroy() = web.destroy()
    override fun stop() = web.stopLoading()
    override fun atTop(): Boolean = web.scrollY <= 0 && !web.canScrollVertically(-1)
    override fun userAgent(): String = web.settings.userAgentString ?: ""

    override fun inspect(cb: () -> Unit) {
        if (web.url.isNullOrBlank()) { cb(); return }
        web.evaluateJavascript(DETECT_JS) { raw ->
            try {
                val str = JSONTokener(raw).nextValue()
                if (str is String) info = JSONObject(str)
            } catch (_: Exception) {
            }
            host.onInfo(this)
            cb()
        }
    }

    override fun cookies(urls: List<String>, cb: (String) -> Unit) = cb(CookieJar.collect(*urls.toTypedArray()))
}
