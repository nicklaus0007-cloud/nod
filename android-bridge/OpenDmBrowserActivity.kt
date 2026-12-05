package org.opendm.app

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * Navigateur intégré natif Android avec interception réseau (shouldInterceptRequest)
 * pour capturer les flux .m3u8 / .mpd / .mp4 et pages vidéo (YouTube, streaming, etc.)
 * et les envoyer directement à OpenDmEngine (127.0.0.1:45678/api/intercept/prompt).
 */
class OpenDmBrowserActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var fabDownload: Button
    private val detectedStreams = CopyOnWriteArrayList<String>()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this)
        webView = WebView(this)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val reqUrl = request?.url?.toString() ?: return null
                val lower = reqUrl.lowercase()
                if (
                    lower.contains(".m3u8") ||
                    lower.contains(".mpd") ||
                    lower.endsWith(".mp4") ||
                    lower.contains(".mp4?")
                ) {
                    if (!detectedStreams.contains(reqUrl)) {
                        detectedStreams.add(0, reqUrl)
                        runOnUiThread {
                            fabDownload.visibility = View.VISIBLE
                        }
                    }
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                // Always show the capture button on video/streaming pages
                if (url != null && (url.contains("youtube.com/watch") || url.contains("youtu.be") || detectedStreams.isNotEmpty())) {
                    fabDownload.visibility = View.VISIBLE
                }
            }
        }

        fabDownload = Button(this).apply {
            text = "↓"
            textSize = 22f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#EF4444"))
            visibility = View.GONE
            setOnClickListener { showCaptureMenu() }
        }

        val fabParams = FrameLayout.LayoutParams(150, 150).apply {
            gravity = Gravity.BOTTOM or Gravity.END
            setMargins(0, 0, 42, 48)
        }

        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        root.addView(fabDownload, fabParams)
        setContentView(root)

        val initialUrl = intent.getStringExtra("url") ?: "https://www.youtube.com"
        webView.loadUrl(initialUrl)
    }

    private fun showCaptureMenu() {
        val currentPageUrl = webView.url ?: return
        val options = mutableListOf("Télécharger la page / vidéo actuelle")
        val urls = mutableListOf(currentPageUrl)

        detectedStreams.take(6).forEach { stream ->
            val tag = when {
                stream.contains(".m3u8") -> "Flux HLS (.m3u8)"
                stream.contains(".mpd") -> "Flux DASH (.mpd)"
                else -> "Flux vidéo (.mp4)"
            }
            options.add("$tag : ${stream.substringAfterLast("/").substringBefore("?")}")
            urls.add(stream)
        }

        AlertDialog.Builder(this)
            .setTitle("Vidéo trouvée — OpenDM")
            .setItems(options.toTypedArray()) { _, which ->
                sendToOpenDm(urls[which], currentPageUrl)
            }
            .setNegativeButton("Annuler", null)
            .show()
    }

    private fun sendToOpenDm(targetUrl: String, pageUrl: String) {
        val cookies = CookieManager.getInstance().getCookie(targetUrl)
        val ua = webView.settings.userAgentString
        thread(isDaemon = true) {
            try {
                val conn = URL("http://127.0.0.1:45678/api/intercept/prompt").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.setRequestProperty("Content-Type", "application/json")
                conn.doOutput = true

                val payload = JSONObject()
                    .put("url", targetUrl)
                    .put("referrer", pageUrl)
                    .put("user_agent", ua)
                    .apply {
                        if (!cookies.isNullOrEmpty()) put("cookies", cookies)
                    }
                    .toString()

                conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
                val code = conn.responseCode
                runOnUiThread {
                    if (code in 200..299) {
                        Toast.makeText(this, "Envoyé vers OpenDM !", Toast.LENGTH_SHORT).show()
                        finish()
                    } else {
                        Toast.makeText(this, "Erreur OpenDM ($code)", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "Erreur : ${e.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    override fun onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }
}
