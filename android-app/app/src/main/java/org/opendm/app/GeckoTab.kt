package org.opendm.app

import android.content.Context
import android.util.Log
import android.view.View
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebExtensionController
import org.mozilla.geckoview.WebResponse

/** Moteur Firefox (GeckoView) partagé par tous les onglets + extension intégrée OpenDM. */
object Gecko {
    private var runtime: GeckoRuntime? = null
    var ext: WebExtension? = null
        private set
    private val waiters = mutableListOf<(WebExtension) -> Unit>()

    fun runtime(ctx: Context): GeckoRuntime {
        runtime?.let { return it }
        val r = GeckoRuntime.create(ctx.applicationContext)
        runtime = r
        // les extensions installées par l'utilisateur sont acceptées sans fenêtre supplémentaire
        r.webExtensionController.setPromptDelegate(object : WebExtensionController.PromptDelegate {
            override fun onInstallPromptRequest(
                extension: WebExtension, permissions: Array<String>, origins: Array<String>, dataCollectionPermissions: Array<String>,
            ): GeckoResult<WebExtension.PermissionPromptResponse>? =
                GeckoResult.fromValue(WebExtension.PermissionPromptResponse(true, false, false))
        })
        r.webExtensionController.ensureBuiltIn("resource://android/assets/opendm-ext/", "opendm@opendm.org").accept(
            { e ->
                if (e != null) {
                    ext = e
                    val copy = waiters.toList(); waiters.clear()
                    App.main.post { copy.forEach { cb -> cb(e) } }
                }
            },
            { t -> Log.e("OpenDM", "Extension intégrée", t) },
        )
        return r
    }

    fun withExt(cb: (WebExtension) -> Unit) {
        val e = ext
        if (e != null) cb(e) else waiters.add(cb)
    }

    fun controller(ctx: Context): WebExtensionController = runtime(ctx).webExtensionController

    /** Installe une extension (.xpi ou lien addons.mozilla.org). */
    fun install(ctx: Context, raw: String, done: (String) -> Unit) {
        val url = xpiUrl(raw)
        if (url == null) { done("Lien d'extension non reconnu"); return }
        controller(ctx).install(url, WebExtensionController.INSTALLATION_METHOD_MANAGER).accept(
            { e -> App.main.post { done("Extension installée : " + (e?.metaData?.name ?: "")) } },
            { t -> App.main.post { done("Installation impossible : " + (t?.message ?: "erreur")) } },
        )
    }

    /** Transforme « ublock-origin » ou une page addons.mozilla.org en lien de téléchargement .xpi. */
    fun xpiUrl(raw: String): String? {
        val t = raw.trim()
        if (t.isEmpty()) return null
        if (t.contains(".xpi")) return t
        val slug = Regex("addons\\.mozilla\\.org/(?:[\\w-]+/)?(?:android|firefox)/addon/([^/?#]+)").find(t)?.groupValues?.get(1)
            ?: if (Regex("^[\\w.@-]+$").matches(t)) t else null
        return slug?.let { "https://addons.mozilla.org/firefox/downloads/latest/$it/latest.xpi" }
    }
}

/** Onglet moteur Firefox. */
class GeckoTab(ctx: Context, host: Host) : EngineTab(host) {
    private val session = GeckoSession()
    private val gv = GeckoView(ctx)
    override val view: View get() = gv

    private var curUrl: String? = null
    private var curTitle: String? = null
    private var back = false
    private var scrollY = 0
    private var port: WebExtension.Port? = null
    private var reqSeq = 0
    private val pendingCookies = HashMap<Int, (String) -> Unit>()
    private val inspectWaiters = mutableListOf<() -> Unit>()
    private val appCtx = ctx.applicationContext

    override val url: String? get() = curUrl
    override val title: String? get() = curTitle

    private val portDelegate = object : WebExtension.PortDelegate {
        override fun onPortMessage(message: Any, port: WebExtension.Port) {
            val o = message as? JSONObject ?: return
            when (o.optString("type")) {
                "info" -> {
                    info = o
                    host.onInfo(this@GeckoTab)
                    flushInspect()
                }
                "media" -> host.onMedia(this@GeckoTab, o.optString("url"))
                "cookies" -> pendingCookies.remove(o.optInt("reqId"))?.invoke(o.optString("value"))
            }
        }

        override fun onDisconnect(port: WebExtension.Port) {
            if (this@GeckoTab.port === port) this@GeckoTab.port = null
        }
    }

    private val messageDelegate = object : WebExtension.MessageDelegate {
        override fun onConnect(port: WebExtension.Port) {
            this@GeckoTab.port = port
            port.setDelegate(portDelegate)
            applyConfig()
        }
    }

    init {
        val tab = this
        session.setNavigationDelegate(object : GeckoSession.NavigationDelegate {
            override fun onLocationChange(
                session: GeckoSession, url: String?,
                perms: MutableList<GeckoSession.PermissionDelegate.ContentPermission>, hasUserGesture: Boolean,
            ) {
                if (url == null || url == curUrl) return
                curUrl = url
                if (url.startsWith("about:")) return
                resetPage()
                host.onUrl(tab, url, true)
            }

            override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) { back = canGoBack }

            override fun onNewSession(session: GeckoSession, uri: String): GeckoResult<GeckoSession>? {
                // pas de fenêtres pop-up : le lien s'ouvre dans l'onglet en cours (sauf pub)
                if (!(Settings.adblock && AdBlock.isAd(uri))) App.main.post { session.loadUri(uri) }
                return null
            }
        })
        session.setProgressDelegate(object : GeckoSession.ProgressDelegate {
            override fun onPageStart(session: GeckoSession, url: String) { host.onProgress(tab, 5) }
            override fun onProgressChange(session: GeckoSession, progress: Int) { host.onProgress(tab, progress) }
            override fun onPageStop(session: GeckoSession, success: Boolean) {
                host.onProgress(tab, 100)
                curUrl?.let { u -> host.onPageFinished(tab, u) }
            }
        })
        session.setContentDelegate(object : GeckoSession.ContentDelegate {
            override fun onTitleChange(session: GeckoSession, title: String?) { curTitle = title }
            override fun onContextMenu(session: GeckoSession, screenX: Int, screenY: Int, element: GeckoSession.ContentDelegate.ContextElement) {
                if (element.linkUri == null && element.srcUri == null) return
                host.onContextMenu(tab, element.linkUri, element.srcUri, element.type, element.linkText ?: element.title)
            }
            override fun onExternalResponse(session: GeckoSession, response: WebResponse) {
                val u = response.uri
                val type = response.headers["Content-Type"] ?: response.headers["content-type"]
                if (u.contains(".xpi") || (type ?: "").contains("x-xpinstall")) {
                    Gecko.install(appCtx, u) { msg -> android.widget.Toast.makeText(appCtx, msg, android.widget.Toast.LENGTH_LONG).show() }
                    return
                }
                val cd = response.headers["Content-Disposition"] ?: response.headers["content-disposition"]
                host.onDownload(tab, u, userAgent(), cd, type)
            }
        })
        session.setScrollDelegate(object : GeckoSession.ScrollDelegate {
            override fun onScrollChanged(session: GeckoSession, scrollX: Int, scrollY: Int) { this@GeckoTab.scrollY = scrollY }
        })
        session.open(Gecko.runtime(ctx))
        gv.setSession(session)
        Gecko.withExt { e -> session.webExtensionController.setMessageDelegate(e, messageDelegate, "opendm") }
    }

    private fun flushInspect() {
        val copy = inspectWaiters.toList(); inspectWaiters.clear()
        copy.forEach { it() }
    }

    override fun applyConfig() {
        try { port?.postMessage(JSONObject().put("type", "config").put("adblock", Settings.adblock)) } catch (_: Exception) {}
    }

    override fun load(u: String) = session.loadUri(u)
    override fun canGoBack() = back
    override fun goBack() = session.goBack()
    override fun goForward() = session.goForward()
    override fun reload() = session.reload()
    override fun destroy() = session.close()
    override fun stop() = session.stop()
    override fun atTop(): Boolean = scrollY <= 0
    override fun userAgent(): String = info.optString("ua").ifBlank { GeckoSession.getDefaultUserAgent() }

    override fun inspect(cb: () -> Unit) {
        val p = port
        if (p == null) { cb(); return }
        inspectWaiters.add(cb)
        try { p.postMessage(JSONObject().put("type", "inspect")) } catch (_: Exception) { flushInspect(); return }
        App.main.postDelayed({ if (inspectWaiters.isNotEmpty()) flushInspect() }, 700)
    }

    override fun cookies(urls: List<String>, cb: (String) -> Unit) {
        val p = port
        if (p == null) { cb(""); return }
        val id = ++reqSeq
        pendingCookies[id] = cb
        try {
            p.postMessage(JSONObject().put("type", "cookies").put("reqId", id).put("urls", JSONArray(urls)))
        } catch (_: Exception) {
            pendingCookies.remove(id)?.invoke(""); return
        }
        App.main.postDelayed({ pendingCookies.remove(id)?.invoke("") }, 1500)
    }
}
